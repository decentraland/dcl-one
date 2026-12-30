import type {
  Entity,
  IEngine,
  INetowrkEntity,
  INetowrkParent,
  ISyncComponents,
  TransformComponent,
  TransformType
} from '@dcl/ecs'
import {
  CrdtMessageType,
  EntityState,
  EntityUtils,
  NetworkEntity as _NetworkEntity,
  NetworkParent as _NetworkParent,
  ProcessMessageResultType,
  Schemas,
  SyncComponents as _SyncComponents,
  Transform as _Transform
} from '@dcl/ecs'
import { fromPartName, getBuiltParts, toPartName } from '../network/level-parts'
import type { AnyComponent, LevelFile } from './level-file'
import { copyValue, readLevelFile } from './level-file'
import type { Scope, Scopes } from './scope'

/** A level of the scene, as the build lists it. */
export type LevelEntry = { id: string; name: string; path: string }

/** @public */
export type LevelPlacement = Partial<Pick<TransformType, 'position' | 'rotation' | 'scale'>> & {
  /** What the copy hangs from. The scene, by default. */
  parent?: Entity
}

/** @public */
export type SpawnOptions = LevelPlacement & {
  /** Whether every player sees the copy. True by default. */
  shared?: boolean
}

/** @public */
export type SlotOptions = SpawnOptions & {
  /** The level that is there until somebody loads another. */
  initial?: string
}

/** @public */
export type LevelSlot = {
  /** What the level hangs from. It stays when the level goes. */
  readonly entity: Entity
  /** Loads a level in place of the one that is there. Nothing happens if it is the same one. */
  load(name: string): void
  unload(): void
}

/** @public */
export type SpawnedLevel = {
  /** What the copy hangs from, to move it or attach it to something. */
  readonly entity: Entity
  unload(): void
}

declare global {
  // The scripts that run, which the scene's boot code makes
  var __DCL_SCRIPT_INSTANCES__: Map<string, { instance: any; entity: Entity; path: string }>
}

/** What the loader needs to know about the components of smart items. */
export type LevelParts = {
  /** The component that says which scripts an entity has. */
  scriptComponent: string
  /** Reads the ids that the parts have in the level. Answers with what gives each value to a copy. */
  read(
    values: Iterable<{ component: string; value: unknown }>
  ): (copy: {
    toEntity(part: number): Entity | undefined
    toId(id: number): number
  }) => (component: AnyComponent, value: unknown) => unknown
  /** Whether anything is kept of the entity, which has to be told when it goes. */
  isKept(entity: Entity): boolean
  /** Stops everything the entity does, and forgets it. */
  forget(entity: Entity): void
}

type ScriptToRun = { entity: Entity; path: string; priority: number; layout?: string; module: unknown }

export type LoaderHost = {
  levels: readonly LevelEntry[]
  readFile(path: string): Promise<string>
  /** The modules of the scripts that levels use, by path. */
  scripts: Record<string, unknown>
  runScripts(engine: IEngine, scripts: ScriptToRun[]): void
  parts: LevelParts
  scopes: Scopes
  /** Whether this player has what the others had shared before. */
  isSynced(): boolean
  /** The highest number of the entities that the scene itself has, which every player shares. */
  maxSceneEntity: number
}

/** What is loaded somewhere. Players share this, and each of them makes the parts. */
type Copy = {
  /** The id of the level, or nothing. */
  level: string
  /** Tells one load from another, also of the same level. */
  load: number
  /** The copy whose code made this one, which it goes away with. 0: none. */
  within: number
}

type Instance = {
  net: number
  copy: Copy
  marker: Marker
  isShared: boolean
  file: LevelFile
  entities: Map<number, Entity>
  /** The parts that peers know of, and are not destroyed. */
  sharedParts: Set<number>
  destroyed: Set<number>
  /** Entities of destroyed parts. What they started, such as a timer, goes on until the copy goes. */
  removed: Entity[]
  scope: Scope
  isStarted: boolean
  scripts: { stop(): void; key: string }[]
}

/** The entity that a copy hangs from. */
type Marker = {
  entity: Entity
  isShared: boolean
  isSpawned: boolean
  isMine: boolean
  /** A change that is written at the end of the tick. For a copy only this player has, what it is. */
  asked?: Copy
  /** What a slot has before anyone changes it. */
  initial?: Copy
  /** How many changes this player made before it knew what the others have. */
  early: number
  parent?: Entity
  owner?: Instance
  shown?: Instance
}

/** What the entity of a spawned copy is called, under a network id of its own. No part has it. */
const SPAWNED_NAME = toPartName(0)
const FIRST = Number.MAX_VALUE
const LAST = -Number.MAX_VALUE
/** The state of the others comes in pieces, the first of which says that it is here. */
const SECONDS_FOR_STATE = 1
const SECONDS_BETWEEN_SWEEPS = 1
const SECONDS_UNCLAIMED = 10
const MAX_SECONDS_TO_RETRY = 30

/** 32 bits that differ for different texts (FNV-1a, mixed), and are never 0. */
export function hash(text: string): number {
  let value = 0x811c9dc5
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193)
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b)
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35)
  return (value ^ (value >>> 16)) >>> 0 || 1
}

const randomLoad = () => 2 ** 32 + Math.floor(Math.random() * 2 ** 48)
const toTransform = ({ position, rotation, scale }: LevelPlacement, parent: Entity | undefined): TransformType => ({
  position: position ?? { x: 0, y: 0, z: 0 },
  rotation: rotation ?? { x: 0, y: 0, z: 0, w: 1 },
  scale: scale ?? { x: 1, y: 1, z: 1 },
  parent
})
const isSame = (a: Copy, b: Copy) => a.level === b.level && a.load === b.load && a.within === b.within

/** Defines the components of the loader, which has to be done before the scene starts. */
export function defineLevelComponents(engine: IEngine) {
  return {
    Loaded: engine.defineComponent('level::Copy', {
      level: Schemas.String,
      load: Schemas.Int64,
      within: Schemas.Int64
    }),
    // Not a part of the copy's value, so that a player who destroys one can't undo an unload.
    Destroyed: engine.defineComponent('level::Destroyed', {
      load: Schemas.Int64,
      parts: Schemas.Array(Schemas.Int)
    })
  }
}

export function createLoader(engine: IEngine, host: LoaderHost) {
  const { Loaded, Destroyed } = defineLevelComponents(engine)
  const Transform = engine.getComponent(_Transform.componentId) as TransformComponent
  const NetworkEntity = engine.getComponent(_NetworkEntity.componentId) as INetowrkEntity
  const NetworkParent = engine.getComponent(_NetworkParent.componentId) as INetowrkParent
  const SyncComponents = engine.getComponent(_SyncComponents.componentId) as ISyncComponents
  const builtParts = getBuiltParts(engine)

  const markers = new Map<Entity, Marker>()
  const slots = new Map<string, { slot: LevelSlot; marker: Marker }>()
  const instances = new Map<number, Instance>()
  const owners = new Map<Entity, Instance>()
  const instanceOfScope = new Map<Scope, Instance>()
  /** The copies that were here. What peers still say of their parts is old. */
  const retired = new Set<number>()
  const unclaimed = new Map<Entity, number>()

  const isRemoved = (entity: Entity) => engine.getEntityState(entity) === EntityState.Removed

  // ---- Levels and their files

  function findLevel(name: string): string {
    const { levels } = host
    const level = levels.find((entry) => entry.name === name) ?? levels.find((entry) => entry.id === name)
    if (level) return level.id
    const names = levels.map((entry) => JSON.stringify(entry.name)).join(', ')
    throw new Error(`There is no level ${JSON.stringify(name)} in this scene. It has: ${names || 'none'}`)
  }

  type OpenFile = LevelFile & { getValues: ReturnType<LevelParts['read']> }
  const files = new Map<string, OpenFile | 'loading' | 'failed'>()

  async function readFile({ id, name, path }: LevelEntry) {
    for (let seconds = 1; ; seconds = Math.min(seconds * 2, MAX_SECONDS_TO_RETRY)) {
      let text: string
      try {
        text = await host.readFile(path)
      } catch (error) {
        console.error(`The level "${name}" can't be read. Trying again in ${seconds} s.`, error)
        await sleep(seconds)
        continue
      }
      try {
        const file = readLevelFile(engine, text)
        const getValues = host.parts.read(
          file.values.map(({ component, value }) => ({ component: component.componentName, value }))
        )
        files.set(id, { ...file, getValues })
      } catch (error) {
        console.error(`The level "${name}" can't be loaded.`, error)
        files.set(id, 'failed')
      }
      return
    }
  }

  const sleeping = new Map<() => void, number>()
  const sleep = (seconds: number) => new Promise<void>((resolve) => sleeping.set(resolve, seconds))

  function wake(dt: number) {
    for (const [resolve, seconds] of sleeping) {
      if (seconds > dt) {
        sleeping.set(resolve, seconds - dt)
      } else {
        sleeping.delete(resolve)
        resolve()
      }
    }
  }

  function getFile(id: string): OpenFile | undefined {
    const file = files.get(id)
    if (typeof file === 'object') return file
    if (!file) {
      const entry = host.levels.find((level) => level.id === id)
      files.set(id, entry ? 'loading' : 'failed')
      if (entry) void readFile(entry)
      else console.error(`Another player loaded a level that this scene does not have: ${id}`)
    }
    return undefined
  }

  // ---- Entities

  function forget(entity: Entity) {
    builtParts.delete(entity)
    owners.delete(entity)
    host.parts.forget(entity)
  }

  /** Removes an entity without telling peers, who find out by themselves that it has to go. */
  function removeQuietly(entity: Entity) {
    for (const component of [NetworkEntity, NetworkParent, SyncComponents]) {
      if (component.has(entity)) component.deleteFrom(entity)
    }
    if (!isRemoved(entity)) engine.removeEntity(entity)
  }

  const toKey = ({ networkId, entityId }: { networkId: number; entityId: Entity }) => `${networkId}:${entityId}`

  // One read of the tree serves all that is removed in a tick.
  let childrenOf: Map<Entity, Entity[]> | undefined

  function getChildren(parent: Entity): readonly Entity[] {
    if (!childrenOf) {
      const children = (childrenOf = new Map<Entity, Entity[]>())
      const add = (child: Entity, of: Entity | undefined) => {
        if (!of) return
        const siblings = children.get(of)
        if (siblings) siblings.push(child)
        else children.set(of, [child])
      }
      for (const [entity, { parent }] of engine.getEntitiesWith(Transform)) add(entity, parent)
      const names = new Map<string, Entity>()
      for (const [entity, name] of engine.getEntitiesWith(NetworkEntity)) names.set(toKey(name), entity)
      for (const [entity, name] of engine.getEntitiesWith(NetworkParent)) add(entity, names.get(toKey(name)))
    }
    return childrenOf.get(parent) ?? []
  }

  function* withDescendants(entities: Iterable<Entity>): Iterable<Entity> {
    const found = new Set(entities)
    for (const entity of found) {
      yield entity
      for (const child of getChildren(entity)) found.add(child)
    }
  }

  // ---- Markers

  function findNamed(networkId: number, entityId: Entity): Entity | undefined {
    for (const [entity, name] of engine.getEntitiesWith(NetworkEntity)) {
      if (name.networkId === networkId && name.entityId === entityId && !isRemoved(entity)) return entity
    }
    return undefined
  }

  const getWanted = (marker: Marker): Copy | undefined => marker.asked ?? Loaded.getOrNull(marker.entity) ?? undefined

  const isWithinLoaded = ({ within }: Copy) => within === 0 || instances.has(within)

  /** Removes the entity that a copy hangs from, with the copy. */
  function drop(marker: Marker) {
    if (!markers.delete(marker.entity)) return
    if (marker.shown) takeDown(marker.shown)
    for (const [name, slot] of slots) if (slot.marker === marker) slots.delete(name)
    removeQuietly(marker.entity)
    forget(marker.entity)
  }

  function getOwner(entity: Entity): Instance | undefined {
    const owner = owners.get(entity)
    if (owner) return owner
    for (const instance of instances.values()) if (instance.scope.entities.has(entity)) return instance
    return undefined
  }

  const getCurrentOwner = (): Instance | undefined => {
    const scope = host.scopes.getCurrent()
    return scope && instanceOfScope.get(scope)
  }

  /** Makes an entity that the copy making it does not have to clean up: that is done here. */
  function addMarkerEntity(): Entity {
    const entity = engine.addEntity()
    host.scopes.getCurrent()?.entities.delete(entity)
    return entity
  }

  let isReady = false
  let secondsSynced = 0
  let isStarting = false

  /** Whether somebody loaded or unloaded something in the slot, as far as this player knows. */
  function isChanged({ entity, initial }: Marker): boolean {
    const now = Loaded.getOrNull(entity)
    return !now || !initial || !isSame(now, initial)
  }

  /** Forgets what this player changed before it knew that somebody else had. */
  function dropEarly(marker: Marker) {
    if (marker.early === 0 || !isChanged(marker)) return
    marker.early = 0
    marker.asked = undefined
  }

  function ask(marker: Marker, level: string) {
    if (!markers.has(marker.entity) || isRemoved(marker.entity)) {
      console.error('The place to load a level in is not in the scene any more')
      return
    }
    dropEarly(marker)
    const wanted = getWanted(marker)
    if ((wanted?.level ?? '') === level) return
    const within = wanted?.within ?? 0
    // What a script does as the scene or its level starts, every player's does. It can't undo what
    // somebody has done since, so it is numbered for all of them to ask for the same.
    const isUnknown = !isReady && !isChanged(marker)
    const isEarly = marker.isShared && !marker.isSpawned && (isUnknown || isStarting)
    marker.early = isEarly ? marker.early + 1 : 0
    marker.asked = { level, load: isEarly ? marker.early : randomLoad(), within }
  }

  function createSlot(
    name: string,
    { initial, shared = true, parent, ...place }: SlotOptions,
    owner: Instance | undefined
  ): LevelSlot {
    const isShared = shared && (!owner || owner.isShared)
    const within = isShared && owner ? owner.net : 0
    const id = `${isShared}:${owner?.net ?? 0}:${name}`
    const existing = slots.get(id)
    if (existing) return existing.slot

    const level = initial === undefined ? '' : findLevel(initial)
    const first: Copy = { level, load: 0, within }
    let entity: Entity | undefined
    if (isShared) {
      // High numbers, as scenes count theirs from 1
      const networkName = (hash(`${name}:${within}`) | 0x80000000) >>> 0
      entity = findNamed(0, networkName as Entity)
      if (entity === undefined) {
        entity = addMarkerEntity()
        NetworkEntity.create(entity, { networkId: 0, entityId: networkName as Entity })
      }
      const shares = [Loaded.componentId, Destroyed.componentId]
      // Players can have different numbers for the parent, and each of them has the slot.
      if (parent === undefined) shares.push(Transform.componentId)
      SyncComponents.createOrReplace(entity, { componentIds: shares })
      if (!Loaded.has(entity)) Loaded.create(entity, first)
    } else {
      entity = addMarkerEntity()
    }
    if (!Transform.has(entity)) Transform.create(entity, toTransform(place, parent))

    const marker: Marker = {
      entity,
      isShared,
      isSpawned: false,
      isMine: true,
      early: 0,
      initial: first,
      parent,
      owner
    }
    if (!isShared) marker.asked = first
    // (peers may have told of this one before)
    const known = markers.get(entity)
    if (known?.shown) {
      marker.shown = known.shown
      known.shown.marker = marker
    }
    markers.set(entity, marker)
    const slot: LevelSlot = {
      entity,
      load: (levelName) => ask(marker, findLevel(levelName)),
      unload: () => ask(marker, '')
    }
    slots.set(id, { slot, marker })
    return slot
  }

  /** One of this player's own that is empty. Removing it could cross what a peer says of it. */
  function findEmpty(within: number): Marker | undefined {
    for (const marker of markers.values()) {
      if (!marker.isMine || !marker.isSpawned || !marker.isShared || marker.asked || marker.shown) continue
      const loaded = Loaded.getOrNull(marker.entity)
      if (loaded && !loaded.level && loaded.within === within) return marker
    }
    return undefined
  }

  function spawn(name: string, { shared = true, parent, ...place }: SpawnOptions = {}): SpawnedLevel {
    const level = findLevel(name)
    const owner = getCurrentOwner()
    const within = shared && owner?.isShared ? owner.net : 0
    const networkParent = parent === undefined ? null : NetworkEntity.getOrNull(parent)
    if (shared && parent !== undefined && !networkParent) {
      throw new Error(
        'Other players do not know the parent of this level. Share the parent with syncEntity, or use `shared: false`.'
      )
    }

    let marker = shared ? findEmpty(within) : undefined
    const entity = marker?.entity ?? addMarkerEntity()
    if (!marker) {
      marker = { entity, isShared: shared, isSpawned: true, isMine: true, early: 0 }
      markers.set(entity, marker)
      if (shared) {
        // A name of its own, and not the entity's: a player who comes back starts counting again.
        NetworkEntity.create(entity, { networkId: hash(`${randomLoad()}`), entityId: SPAWNED_NAME })
        SyncComponents.create(entity, {
          componentIds: [Loaded.componentId, Destroyed.componentId, Transform.componentId]
        })
      }
    }
    marker.parent = parent
    marker.owner = owner
    if (networkParent && shared) NetworkParent.createOrReplace(entity, { ...networkParent })
    else if (NetworkParent.has(entity)) NetworkParent.deleteFrom(entity)
    Transform.createOrReplace(entity, toTransform(place, parent))

    const load = randomLoad()
    const spawned = marker
    marker.asked = { level, load, within }
    return {
      entity,
      unload() {
        // By now the entity can be another copy's.
        if (getWanted(spawned)?.load === load) spawned.asked = { level: '', load, within }
      }
    }
  }

  // ---- Parts

  /** Whether a peer has already said something of this component, a removal included. */
  function hasArrived(component: AnyComponent, entity: Entity): boolean {
    if (component.has(entity)) return true
    // (internal, so not in the types of @dcl/ecs)
    const { __dry_run_updateFromCrdt: receive } = component as unknown as {
      __dry_run_updateFromCrdt?(message: object): ProcessMessageResultType
    }
    const answer = receive?.({
      type: CrdtMessageType.PUT_COMPONENT,
      componentId: component.componentId,
      entityId: entity,
      timestamp: 1,
      data: new Uint8Array()
    })
    return answer !== undefined && answer !== ProcessMessageResultType.StateUpdatedTimestamp
  }

  function getNet(marker: Marker, load: number): number {
    const name = marker.isShared ? NetworkEntity.getOrNull(marker.entity) : null
    return hash(`${name ? toKey(name) : `own:${marker.entity}`}:${load}`)
  }

  function place(marker: Marker, copy: Copy, file: OpenFile) {
    const { isShared } = marker
    const net = getNet(marker, copy.load)
    retired.delete(net)

    // Parts that a peer changed before this player had them. Their values stay.
    const arrived = new Map<number, Entity>()
    if (isShared) {
      for (const [entity, name] of engine.getEntitiesWith(NetworkEntity)) {
        if (name.networkId !== net || isRemoved(entity)) continue
        const part = fromPartName(name)
        if (part !== undefined) arrived.set(part, entity)
      }
    }
    const listed = isShared ? Destroyed.getOrNull(marker.entity) : null
    const destroyed = new Set(listed?.load === copy.load ? listed.parts : [])

    const instance: Instance = {
      net,
      copy: { ...copy },
      marker,
      isShared,
      file,
      entities: new Map(),
      sharedParts: new Set(),
      destroyed,
      removed: [],
      scope: host.scopes.createScope(),
      isStarted: false,
      scripts: []
    }
    const { entities } = instance

    for (const { part, parent, isShared: isPartShared, sharesTransform } of file.parts) {
      const early = arrived.get(part)
      if (destroyed.has(part)) continue
      const isParentGone = parent !== undefined && !entities.has(parent)
      if (isParentGone && !(early !== undefined && NetworkParent.has(early))) {
        if (isShared && isPartShared) destroyed.add(part)
        continue
      }
      const entity = early ?? engine.addEntity()
      host.scopes.getCurrent()?.entities.delete(entity)
      entities.set(part, entity)
      owners.set(entity, instance)
      if (!isShared || !isPartShared) continue
      instance.sharedParts.add(part)
      if (early === undefined) NetworkEntity.create(entity, { networkId: net, entityId: toPartName(part) })
      if (sharesTransform && !hasArrived(NetworkParent, entity)) {
        const parentName =
          parent === undefined ? NetworkEntity.get(marker.entity) : { networkId: net, entityId: toPartName(parent) }
        NetworkParent.create(entity, { ...parentName })
      }
    }

    const getValue = file.getValues({
      toEntity: (part) => entities.get(part),
      toId: (id) => (hash(`${net}:${id}`) >>> 2) + 0x40000000
    })
    const parents = new Map(file.parts.map(({ part, parent }) => [part, parent]))
    const built = new Map<Entity, Set<number>>()
    for (const { component, part, value } of file.values) {
      const entity = entities.get(part)
      if (entity === undefined) continue
      if (component.componentId === SyncComponents.componentId && !isShared) continue
      if (arrived.has(part) && hasArrived(component, entity)) continue
      if (component.componentId === Transform.componentId) {
        const parent = parents.get(part)
        const { position, rotation, scale } = copyValue(value) as TransformType
        Transform.create(
          entity,
          parent === undefined
            ? toTransform({ scale }, marker.entity)
            : toTransform({ position, rotation, scale }, entities.get(parent))
        )
      } else {
        component.create(entity, getValue(component, copyValue(value)))
      }
      if (instance.sharedParts.has(part)) {
        let components = built.get(entity)
        if (!components)
          built.set(entity, (components = new Set([NetworkEntity.componentId, NetworkParent.componentId])))
        components.add(component.componentId)
      }
    }
    for (const [entity, components] of built) builtParts.set(entity, components)

    instances.set(net, instance)
    instanceOfScope.set(instance.scope, instance)
    marker.shown = instance
  }

  function takeDown(instance: Instance) {
    const { net, marker, scope } = instance
    if (!instances.delete(net)) return
    marker.shown = undefined
    if (instance.isShared) retired.add(net)

    for (const script of instance.scripts.reverse()) {
      try {
        scope.run(() => script.stop())
      } catch (error) {
        console.error('[Script Error] stop() failed:', error)
      }
      globalThis.__DCL_SCRIPT_INSTANCES__?.delete(script.key)
    }
    scope.end()
    instanceOfScope.delete(scope)

    for (const inner of [...markers.values()]) {
      if (inner.owner !== instance && getWanted(inner)?.within !== net) continue
      if (inner.isShared && inner.isSpawned && getWanted(inner)?.within === 0) {
        // A copy for everyone, made by one that only this player has: the others have to be told.
        inner.owner = undefined
        const { load } = getWanted(inner)!
        inner.asked = { level: '', load, within: 0 }
      } else {
        drop(inner)
      }
    }

    const roots = [...instance.entities.values(), ...scope.entities]
    // A spawned copy's entity is only there for the copy.
    if (marker.isSpawned) roots.push(...getChildren(marker.entity))
    const parts = new Set(instance.entities.values())
    for (const entity of withDescendants(roots)) {
      const inner = markers.get(entity)
      if (inner) {
        drop(inner)
        continue
      }
      forget(entity)
      if (parts.has(entity)) removeQuietly(entity)
      else if (!isRemoved(entity)) engine.removeEntity(entity)
    }
    for (const entity of instance.removed) {
      forget(entity)
      // (the engine keeps the network name of what it removes)
      if (NetworkEntity.has(entity)) NetworkEntity.deleteFrom(entity)
    }
    scope.entities.clear()

    if (marker.isSpawned && markers.has(marker.entity) && !isRemoved(marker.entity)) clearMarker(marker.entity)
  }

  /** Takes off a spawned copy's entity what the scene put on it, as another copy may use it. */
  function clearMarker(entity: Entity) {
    const own = [NetworkEntity, NetworkParent, SyncComponents, Transform, Loaded, Destroyed].map(
      ({ componentId }) => componentId
    )
    for (const component of engine.componentsIter()) {
      if (own.includes(component.componentId) || !component.has(entity)) continue
      if ('deleteFrom' in component) (component as AnyComponent).deleteFrom(entity)
    }
  }

  /** The part that the entity of another part hangs from now. */
  function getParentPart(instance: Instance, entity: Entity, partOf: Map<Entity, number>): number | undefined {
    const name = NetworkParent.getOrNull(entity)
    if (name) return name.networkId === instance.net ? fromPartName(name) : undefined
    const parent = Transform.getOrNull(entity)?.parent
    return parent ? partOf.get(parent) : undefined
  }

  /** Finds the parts that a player destroyed, here or elsewhere, and lists them for who comes later. */
  function updateDestroyed(instance: Instance) {
    const { marker, copy, entities, sharedParts, destroyed } = instance
    const value = Destroyed.getOrNull(marker.entity)
    const listed = new Set(value?.load === copy.load ? value.parts : [])
    const gone = [...sharedParts].filter((part) => listed.has(part) || isRemoved(entities.get(part)!))

    if (gone.length > 0) {
      const partOf = new Map([...entities].map(([part, entity]) => [entity, part]))
      const below = new Map<number, number[]>()
      for (const [part, entity] of entities) {
        const parent = getParentPart(instance, entity, partOf)
        if (parent !== undefined) below.set(parent, [...(below.get(parent) ?? []), part])
      }
      const all = new Set(gone)
      for (const part of all) {
        for (const child of below.get(part) ?? []) all.add(child)
        const entity = entities.get(part)!
        entities.delete(part)
        if (sharedParts.delete(part)) destroyed.add(part)
        builtParts.delete(entity)
        instance.removed.push(entity)
        // (peers are told of a removal here with the entity's network name, which has to stay)
        if (!isRemoved(entity)) removeQuietly(entity)
      }
    }
    for (const part of listed) destroyed.add(part)
    // A list that another player wrote at the same time can have taken this one's place.
    if (isReady && [...destroyed].some((part) => !listed.has(part))) {
      Destroyed.createOrReplace(marker.entity, { load: copy.load, parts: [...destroyed].sort((a, b) => a - b) })
    }
  }

  // ---- Scripts

  function startScripts(instance: Instance) {
    const Script = engine.getComponentOrNull(host.parts.scriptComponent) as AnyComponent | null
    if (!Script) return
    const scripts: ScriptToRun[] = []
    for (const entity of instance.entities.values()) {
      const value = Script.getOrNull(entity) as { value: Omit<ScriptToRun, 'entity' | 'module'>[] } | null
      for (const script of value?.value ?? []) {
        scripts.push({ ...script, entity, module: host.scripts[script.path] })
      }
    }
    scripts.sort((a, b) => a.priority - b.priority)
    for (const script of scripts) {
      const key = `${script.entity}:${script.path}`
      try {
        instance.scope.run(() => host.runScripts(engine, [script]))
      } catch {
        // (already told of, and the other scripts of the level go on)
      }
      const entry = globalThis.__DCL_SCRIPT_INSTANCES__?.get(key)
      if (!entry) continue
      const { instance: own } = entry
      entry.instance = runInScope(own, instance.scope)
      const folder = script.path.split('/').slice(0, -1).join('/')
      const isFunctional = own === script.module
      instance.scripts.push({
        key,
        stop: () => (isFunctional ? own.stop?.(folder, script.entity) : own.stop?.())
      })
    }
  }

  /** The script, with whatever others call on it run as code of its copy. */
  function runInScope(script: object, scope: Scope): object {
    return new Proxy(script, {
      get(target, name) {
        const value = Reflect.get(target, name, target)
        if (typeof value !== 'function' || name === 'constructor') return value
        return (...args: unknown[]) => scope.run(() => value.apply(target, args))
      }
    })
  }

  // ---- Each tick

  /** The first thing in a tick, so that the systems that scripts add run in it. */
  function start() {
    for (const instance of [...instances.values()]) {
      if (instance.isStarted) continue
      instance.isStarted = true
      isStarting = true
      try {
        startScripts(instance)
      } finally {
        isStarting = false
      }
    }
  }

  function writeAsked(marker: Marker) {
    if (!marker.isShared || isRemoved(marker.entity)) return
    dropEarly(marker)
    // Until this player has what the others shared, it is the only one who sees an early change.
    if (!marker.asked || (marker.early > 0 && !isReady)) return
    Loaded.createOrReplace(marker.entity, marker.asked)
    marker.early = 0
    marker.asked = undefined
  }

  /** The last thing in a tick: a part's values are then those of its level when they are first sent. */
  function update(dt: number) {
    childrenOf = undefined
    wake(dt)
    secondsSynced = host.isSynced() ? secondsSynced + dt : 0
    isReady ||= secondsSynced > SECONDS_FOR_STATE

    for (const [entity] of engine.getEntitiesWith(Loaded, NetworkEntity)) {
      if (markers.has(entity)) continue
      const isSpawned = NetworkEntity.get(entity).entityId === SPAWNED_NAME
      markers.set(entity, { entity, isShared: true, isSpawned, isMine: false, early: 0 })
    }

    for (const marker of [...markers.values()]) {
      if (!markers.has(marker.entity)) continue
      writeAsked(marker)
      const wanted = getWanted(marker)
      const isLeft =
        isRemoved(marker.entity) ||
        (marker.parent !== undefined && isRemoved(marker.parent)) ||
        (wanted && retired.has(wanted.within)) ||
        (marker.isSpawned && !marker.isShared && !wanted?.level)
      if (isLeft) {
        drop(marker)
      } else if (marker.shown && !(wanted && isSame(wanted, marker.shown.copy))) {
        takeDown(marker.shown)
      }
    }

    for (const instance of instances.values()) if (instance.isShared) updateDestroyed(instance)

    for (const marker of markers.values()) {
      const wanted = getWanted(marker)
      if (marker.shown || !wanted?.level || !isWithinLoaded(wanted)) continue
      const file = getFile(wanted.level)
      if (file) place(marker, wanted, file)
    }

    sweep(dt)
  }

  let secondsToSweep = SECONDS_BETWEEN_SWEEPS

  /** Removes what late messages made of parts that are gone, and of loads that lost to another. */
  function sweep(dt: number) {
    secondsToSweep -= dt
    if (secondsToSweep > 0) return
    const passed = SECONDS_BETWEEN_SWEEPS - secondsToSweep
    secondsToSweep = SECONDS_BETWEEN_SWEEPS

    // Copies that are still to be made, for which parts may have arrived
    const expected = new Set<number>()
    for (const marker of markers.values()) {
      const wanted = getWanted(marker)
      if (wanted?.level && !marker.shown) expected.add(getNet(marker, wanted.load))
    }
    for (const [entity, name] of [...engine.getEntitiesWith(NetworkEntity)]) {
      if (fromPartName(name) === undefined || isRemoved(entity) || owners.has(entity) || markers.has(entity)) {
        unclaimed.delete(entity)
        continue
      }
      const { networkId } = name
      const seconds = (unclaimed.get(entity) ?? 0) + passed
      if (retired.has(networkId) || instances.has(networkId)) {
        unclaimed.delete(entity)
        removeQuietly(entity)
      } else if (!expected.has(networkId) && seconds > SECONDS_UNCLAIMED) {
        unclaimed.delete(entity)
        removeQuietly(entity)
      } else {
        unclaimed.set(entity, seconds)
      }
    }
    for (const { scope } of instances.values()) {
      for (const entity of scope.entities) {
        if (isRemoved(entity) && !host.parts.isKept(entity)) scope.entities.delete(entity)
      }
    }
  }

  engine.addSystem(start, FIRST, '@dcl/sdk/levels/start')
  engine.addSystem(update, LAST, '@dcl/sdk/levels/update')

  // ---- For actions

  /** What every player calls the entity, or undefined for one that only this player has. */
  function getSharedName(entity: Entity, owner: Instance | undefined): string | undefined {
    if (owner) {
      for (const [part, its] of owner.entities) if (its === entity) return `part:${part}`
    }
    const name = NetworkEntity.getOrNull(entity)
    if (name) return `network:${toKey(name)}`
    const [number, version] = EntityUtils.fromEntityId(entity)
    return version === 0 && number <= host.maxSceneEntity ? `scene:${number}` : undefined
  }

  /** The slot of an entity. The level that is loaded there stands where the entity does. */
  function at(entity: Entity, shared: boolean): LevelSlot {
    const owner = getOwner(entity)
    const name = shared ? getSharedName(entity, owner) : undefined
    return createSlot(name ?? `entity:${entity}`, { parent: entity, shared: name !== undefined }, owner)
  }

  return {
    slot: (name: string, options: SlotOptions = {}): LevelSlot =>
      createSlot(`slot:${name}`, options, getCurrentOwner()),
    spawn,
    loadAt(entity: Entity, level: string, shared: boolean) {
      // One entity, one level: that of everyone or the player's own.
      at(entity, !shared).unload()
      at(entity, shared).load(level)
    },
    unloadAt(entity: Entity) {
      at(entity, true).unload()
      at(entity, false).unload()
    },
    /** The entities of what is loaded at the entity or below it. */
    getLoaded(entity: Entity): Set<Entity> {
      childrenOf = undefined
      const below = [...withDescendants([entity])].filter((child) => child !== entity && markers.has(child))
      return new Set(withDescendants(below))
    },
    outside: host.scopes.outside,
    /** Has `made` go away with the copy that `by` is of, if it is of one. */
    keepWith(by: Entity, made: Entity) {
      getOwner(by)?.scope.entities.add(made)
    }
  }
}

export type Loader = ReturnType<typeof createLoader>
