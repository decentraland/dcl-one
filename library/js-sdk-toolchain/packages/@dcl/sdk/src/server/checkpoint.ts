import { ComponentType, NetworkEntity, type IEngine, type INetowrkEntity } from '@dcl/ecs'
import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer'
import { shouldSyncComponent } from '../network/state'
import type { ServerClosing } from '../network/server-closing'
import type { ISceneStorage } from './storage'
import { assertStorageKey, serializeStorageValue } from './storage/serialize'

export interface CheckpointOptions<T> {
  /** Stable for replacements, unique to this deployment, room and schema version. */
  key: string
  /** Optional JSON-compatible game data outside network components. */
  capture?: () => T
  /** Periodic saves in scene seconds. Omit for shutdown and manual saves only. */
  intervalSeconds?: number
  onError?: (error: unknown) => void
}

export interface ServerCheckpoint<T> {
  version: 1
  savedAt: number
  entities: { local: number; networkId: number; entityId: number; components: [number, string][] }[]
  game?: T
}

export function checkpointKey(key: string) {
  assertStorageKey(key, 'checkpoint')
  const name = 'sdk-checkpoint-v1-' + key
  assertStorageKey(name, 'checkpoint')
  return name
}

// Keep schema bytes intact across JSON storage, including binary component values.
function hex(bytes: Uint8Array) {
  let result = ''
  for (const value of bytes) result += value.toString(16).padStart(2, '0')
  return result
}

export function captureCheckpoint<T>(engine: IEngine, capture?: () => T): ServerCheckpoint<T> {
  const network = engine.getComponent(NetworkEntity.componentId) as INetowrkEntity
  const entities: ServerCheckpoint<T>['entities'] = []
  const definitions = Array.from(engine.componentsIter()).filter(
    (component) =>
      component.componentId !== network.componentId &&
      component.componentType === ComponentType.LastWriteWinElementSet &&
      shouldSyncComponent(component)
  )
  let bytes = 0
  for (const [local, id] of engine.getEntitiesWith(network)) {
    const components: [number, string][] = []
    for (const definition of definitions) {
      if (!definition.has(local)) continue
      const buffer = new ReadWriteByteBuffer()
      definition.schema.serialize(definition.get(local), buffer)
      bytes += buffer.currentWriteOffset()
      if (bytes > 256 * 1024) throw new Error('Checkpoint exceeds the scene storage value limit')
      components.push([definition.componentId, hex(buffer.toBinary())])
    }
    entities.push({ local, networkId: id.networkId, entityId: id.entityId, components })
  }
  return { version: 1, savedAt: Date.now(), entities, game: capture?.() }
}

export function scheduleCheckpoints<T>(
  engine: IEngine,
  storage: Pick<ISceneStorage, 'set'>,
  listen: (listener: (notice: ServerClosing) => void) => () => void,
  options: CheckpointOptions<T>
) {
  const key = checkpointKey(options.key)
  const interval = options.intervalSeconds
  if (interval !== undefined && (!Number.isFinite(interval) || interval < 1)) {
    throw new Error('Checkpoint interval must be at least one second')
  }
  let elapsed = 0
  let stopped = false
  let closing = false
  let writing = 0

  async function save() {
    if (stopped) throw new Error('Checkpoint schedule stopped')
    writing++
    try {
      const snapshot = captureCheckpoint(engine, options.capture)
      const buffer = new ReadWriteByteBuffer()
      buffer.writeUtf8String(serializeStorageValue(snapshot, 'checkpoint'))
      if (buffer.currentWriteOffset() > 512 * 1024) throw new Error('Checkpoint exceeds the scene storage value limit')
      // Scene storage serializes writes per key, including a final save during a periodic write.
      if (!(await storage.set(key, snapshot))) throw new Error('Checkpoint write failed')
    } finally {
      writing--
    }
  }

  function persist() {
    void save().catch((error) => {
      if (options.onError) options.onError(error)
      else console.error('Server checkpoint failed', error)
    })
  }

  const unsubscribe = listen(() => {
    if (closing || stopped) return
    closing = true
    persist()
  })
  function update(dt: number) {
    if (!closing && interval && (elapsed += dt) >= interval && !writing) {
      elapsed = 0
      persist()
    }
  }
  if (interval) engine.addSystem(update)
  return {
    save,
    stop() {
      if (stopped) return
      stopped = true
      unsubscribe()
      if (interval) engine.removeSystem(update)
    }
  }
}
