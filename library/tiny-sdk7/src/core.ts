// The whole runtime: entity numbers, one last-write-wins store per component, and the CRDT
// messages each tick sends. It keeps the rules of @dcl/ecs's engine for what it does keep, so a
// scene sends what it would send with @dcl/sdk:
// - an entity is a number from 512 up, version in the upper 16 bits (`EntityContainer`);
// - a component's value is written when the tick is sent, once per entity, and not at all when
//   its bytes are what was last sent; each message moves that entity's timestamp by one;
// - a tick's messages go component by component, in @dcl/sdk's order (`rank`), entities in the
//   order they were first changed in the tick, then the removed entities.
// No systems, no input, no messages from the renderer.

import { crdtSendToRenderer } from '~system/EngineApi'
import { encode } from './pb'
import { TOUCH_SCREEN_CONTROLS_RANK } from './generated/order'

/** An entity: its number in the lower 16 bits, its version in the upper 16. */
export type Entity = number & { readonly __entity: unique symbol }

type Store = {
  id: number
  rank: number
  write: (value: any) => void
  values: Map<Entity, any>
  timestamps: Map<Entity, number>
  sent: Map<Entity, Uint8Array>
  dirty: Set<Entity>
}

const stores: Store[] = []

/** The operations of a last-write-wins component, as @dcl/sdk names them. */
export interface Component<T> {
  readonly componentId: number
  create(entity: Entity, value?: T): T
  createOrReplace(entity: Entity, value?: T): T
  getMutable(entity: Entity): T
  get(entity: Entity): Readonly<T>
  getOrNull(entity: Entity): Readonly<T> | null
  has(entity: Entity): boolean
  deleteFrom(entity: Entity): void
}

/**
 * @internal The generated components call this. `rank` is the component's place in the order
 * @dcl/sdk sends a tick's components in.
 */
export function defineComponent<T>(
  id: number,
  rank: number,
  write: (value: T) => void,
  create: () => T = () => ({}) as T
): Component<T> {
  // One store to a component id, as the engine keeps one definition to a number: the first
  // definition stays (the generated components are defined before `onStart` defines its own).
  let store = stores.find((known) => known.id === id)
  if (!store) {
    store = { id, rank, write, values: new Map(), timestamps: new Map(), sent: new Map(), dirty: new Set() }
    let at = stores.length
    while (at > 0 && stores[at - 1].rank > rank) at--
    stores.splice(at, 0, store)
  }
  const { values, sent, dirty } = store
  return {
    componentId: id,
    create(entity, value) {
      if (values.has(entity)) throw new Error(`[create] Component ${id} for ${entity} already exists`)
      const used = value ?? create()
      values.set(entity, used)
      dirty.add(entity)
      return used
    },
    createOrReplace(entity, value) {
      const used = value ?? create()
      values.set(entity, used)
      dirty.add(entity)
      sent.delete(entity)
      return used
    },
    getMutable(entity) {
      if (!values.has(entity)) throw new Error(`[mutable] Component ${id} for ${entity} not found`)
      dirty.add(entity)
      return values.get(entity)
    },
    get(entity) {
      if (!values.has(entity)) throw new Error(`[getFrom] Component ${id} for entity #${entity} not found`)
      return values.get(entity)
    },
    getOrNull(entity) {
      return values.has(entity) ? values.get(entity) : null
    },
    has(entity) {
      return values.has(entity)
    },
    deleteFrom(entity) {
      if (values.delete(entity)) dirty.add(entity)
      sent.delete(entity)
    }
  }
}

// --- entities --------------------------------------------------------------------------------

const RESERVED = 512
let counter = RESERVED
const used = new Set<Entity>()
// the last version removed of each number
const removedVersion = new Map<number, number>()
let toRemove: Entity[] = []

function makeEntity(n: number, version: number): Entity {
  return ((n & 0xffff) | ((version & 0xffff) << 16)) >>> 0 as Entity
}

function newEntity(): Entity {
  if (counter > 0xfffe) throw new Error('It fails trying to generate an entity out of range 65535.')
  const n = counter++
  const removed = removedVersion.get(n)
  const entity = makeEntity(n, removed === undefined ? 0 : removed + 1)
  if (used.has(entity)) return newEntity()
  used.add(entity)
  return entity
}

/** The engine's entities, as @dcl/sdk's `engine` has them. */
export const engine = {
  RootEntity: 0 as Entity,
  PlayerEntity: 1 as Entity,
  CameraEntity: 2 as Entity,

  addEntity(): Entity {
    if (used.size + RESERVED >= counter) return newEntity()
    for (const [n, version] of removedVersion) {
      if (version < 0xffff) {
        const entity = makeEntity(n, version + 1)
        if (!used.has(entity) && !toRemove.includes(entity)) {
          used.add(entity)
          return entity
        }
      }
    }
    return newEntity()
  },

  /** Removes the entity and every component it has; the renderer is told next tick. */
  removeEntity(entity: Entity): void {
    if ((entity & 0xffff) < RESERVED) return
    if (used.delete(entity)) toRemove.push(entity)
    else addRemoved(entity)
    for (const store of stores) {
      if (store.values.delete(entity)) store.dirty.add(entity)
      store.sent.delete(entity)
    }
  }
}

function addRemoved(entity: Entity): void {
  const n = entity & 0xffff
  const version = entity >>> 16
  const last = removedVersion.get(n)
  if (last === undefined || last < version) removedVersion.set(n, version)
  for (let k = 0; k <= version; k++) used.delete(makeEntity(n, k))
}

// --- the messages of a tick ------------------------------------------------------------------

let out = new Uint8Array(1024)
let outView = new DataView(out.buffer)
let outLen = 0

function header(size: number, type: number, entity: number): void {
  if (outLen + size > out.length) {
    const next = new Uint8Array((outLen + size) * 2)
    next.set(out.subarray(0, outLen))
    out = next
    outView = new DataView(out.buffer)
  }
  outView.setUint32(outLen, size, true)
  outView.setUint32(outLen + 4, type, true)
  outView.setUint32(outLen + 8, entity, true)
}

/** @internal Every message of the tick, as one buffer, and forget them. */
export function takeMessages(): Uint8Array {
  outLen = 0
  for (const store of stores) {
    if (!store.dirty.size) continue
    const { id, values, timestamps, sent, dirty, write } = store
    for (const entity of dirty) {
      const timestamp = (timestamps.get(entity) ?? 0) + 1
      if (values.has(entity)) {
        const value = values.get(entity)
        // bytes already written (the default TouchScreenControls) go as they are
        const data = value instanceof Uint8Array ? value : encode(write, value)
        const last = sent.get(entity)
        if (last && last.length === data.length && last.every((byte, k) => byte === data[k])) continue
        sent.set(entity, data)
        timestamps.set(entity, timestamp)
        header(24 + data.length, 1, entity)
        outView.setUint32(outLen + 12, id, true)
        outView.setUint32(outLen + 16, timestamp, true)
        outView.setUint32(outLen + 20, data.length, true)
        out.set(data, outLen + 24)
        outLen += 24 + data.length
      } else {
        timestamps.set(entity, timestamp)
        header(20, 2, entity)
        outView.setUint32(outLen + 12, id, true)
        outView.setUint32(outLen + 16, timestamp, true)
        outLen += 20
      }
    }
    dirty.clear()
  }
  for (const entity of toRemove) {
    header(12, 3, entity)
    outLen += 12
    addRemoved(entity)
  }
  toRemove = []
  return out.slice(0, outLen)
}

// --- the scene's entry points ----------------------------------------------------------------

// TouchScreenControls on the root entity, as @dcl/sdk writes it at start when a scene has not
// chosen its buttons: every on-screen button shown but IA_SECONDARY and IA_ACTION_3 to 6.
const DEFAULT_TOUCH_CONTROLS = new Uint8Array([
  10, 4, 8, 2, 16, 1, 10, 4, 8, 10, 16, 1, 10, 4, 8, 11, 16, 1, 10, 4, 8, 12, 16, 1, 10, 4, 8, 13, 16, 1
])

/**
 * The scene's `onStart` and `onUpdate`. `main` runs at the start of the first update, as
 * @dcl/sdk runs a scene's `main`.
 */
export function run(main?: () => unknown): {
  onStart(): Promise<void>
  onUpdate(dt: number): Promise<void>
} {
  return {
    async onStart() {
      // @dcl/sdk's TouchScreenControls.applyDefaultIfUnset: the default goes out unless a value
      // the scene set already lists a button.
      const controls = defineComponent<any>(1218, TOUCH_SCREEN_CONTROLS_RANK, () => {})
      const set = controls.getOrNull(engine.RootEntity)
      if (!set) controls.createOrReplace(engine.RootEntity, DEFAULT_TOUCH_CONTROLS)
      else if (!set.touchInputs?.length) {
        // a value with other fields keeps them, as @dcl/sdk's `writeDefault` does
        controls.createOrReplace(engine.RootEntity, {
          ...set,
          touchInputs: [2, 10, 11, 12, 13].map((inputAction) => ({ inputAction, hide: true }))
        })
      }
    },
    async onUpdate() {
      if (main) {
        const start = main
        main = undefined
        try {
          const result = start() as { catch?: (fn: (e: unknown) => void) => void } | undefined
          result?.catch?.(console.error)
        } catch (e) {
          console.error(e)
        }
      }
      await crdtSendToRenderer({ data: takeMessages() })
    }
  }
}
