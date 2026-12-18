import { ComponentType, NetworkEntity, Transform, type Entity, type IEngine, type INetowrkEntity } from '@dcl/ecs'
import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer'
import { shouldSyncComponent } from '../network/state'
import { beginStartup } from '../network/startup'
import { checkpointKey, scheduleCheckpoints, type CheckpointOptions, type ServerCheckpoint } from './checkpoint'
import type { ServerClosing } from '../network/server-closing'
import type { ISceneStorage } from './storage'

export interface RecoveryOptions<T> extends CheckpointOptions<T> {
  /** Only called when the storage service confirms the checkpoint is absent. */
  initialize: () => void | Promise<void>
  /** Rebind scene references using the saved local ID to current entity map. */
  restore?: (game: T | undefined, entities: ReadonlyMap<number, Entity>) => void | Promise<void>
}

function decode(hex: string) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex))
    throw new Error('Invalid checkpoint bytes')
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return new ReadWriteByteBuffer(bytes)
}

function restoreEntities<T>(engine: IEngine, snapshot: ServerCheckpoint<T>) {
  if (snapshot.version !== 1 || !Array.isArray(snapshot.entities) || !Number.isSafeInteger(snapshot.savedAt)) {
    throw new Error('Unsupported checkpoint')
  }
  const network = engine.getComponent(NetworkEntity.componentId) as INetowrkEntity
  if (Array.from(engine.getEntitiesWith(network)).length) throw new Error('Recover before creating network entities')
  const localIds = new Set<number>()
  const identities = new Set<string>()
  // Resolve schemas and decode the whole record before mutating the engine.
  const plans = snapshot.entities.map(({ local, networkId, entityId, components }) => {
    const identity = networkId + ':' + entityId
    if (
      ![local, networkId, entityId].every(Number.isSafeInteger) ||
      identities.has(identity) ||
      localIds.has(local) ||
      !Array.isArray(components)
    ) {
      throw new Error('Invalid checkpoint entity')
    }
    identities.add(identity)
    localIds.add(local)
    const seen = new Set<number>()
    const puts = components.map(([id, hex]) => {
      const def = engine.getComponentOrNull(id)
      if (
        !Number.isInteger(id) ||
        seen.has(id) ||
        id === network.componentId ||
        !def ||
        def.componentType !== ComponentType.LastWriteWinElementSet ||
        !shouldSyncComponent(def) ||
        !('createOrReplace' in def)
      ) {
        throw new Error('Unsupported checkpoint component ' + id)
      }
      seen.add(id)
      const buffer = decode(hex)
      const value = def.schema.deserialize(buffer)
      if (buffer.remainingBytes() !== 0) throw new Error('Checkpoint schema mismatch')
      return (entity: Entity, ids: Map<number, Entity>) => {
        if (id === Transform.componentId) {
          const transform = value as { parent?: Entity }
          if (transform.parent) transform.parent = ids.get(transform.parent) ?? engine.RootEntity
        }
        def.createOrReplace(entity, value)
      }
    })
    return { local, networkId, entityId, puts }
  })

  const ids = new Map<number, Entity>()
  try {
    for (const plan of plans) ids.set(plan.local, engine.addEntity())
    for (const plan of plans) {
      const entity = ids.get(plan.local)!
      network.create(entity, { networkId: plan.networkId, entityId: plan.entityId as Entity })
      for (const put of plan.puts) put(entity, ids)
    }
    return ids
  } catch (error) {
    for (const entity of ids.values()) engine.removeEntity(entity)
    throw error
  }
}

export async function recover<T>(
  engine: IEngine,
  storage: Pick<ISceneStorage, 'get' | 'set'>,
  listen: (listener: (notice: ServerClosing) => void) => () => void,
  options: RecoveryOptions<T>
) {
  const release = beginStartup(engine)
  const checkpoint = await storage.get<ServerCheckpoint<T>>(checkpointKey(options.key), { fresh: true })
  if (checkpoint === null) await options.initialize()
  else {
    const ids = restoreEntities(engine, checkpoint)
    await options.restore?.(checkpoint.game, ids)
  }
  const schedule = scheduleCheckpoints(engine, storage, listen, options)
  release()
  return { ...schedule, restored: checkpoint !== null }
}
