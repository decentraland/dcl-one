import { NetworkEntity, type IEngine, type INetowrkEntity, CrdtMessageType } from '@dcl/ecs'
import { readMessages, isNetworkMessage } from './server/utils'

// Track only data supplied by the server. Local entities and client-only
// components on surviving entities belong to the scene.
export function createSnapshotIndex(engine: IEngine) {
  const network = engine.getComponent(NetworkEntity.componentId) as INetowrkEntity
  let known = new Map<string, Set<number>>()

  function record(bytes: Uint8Array) {
    for (const msg of readMessages(bytes)) {
      if (!isNetworkMessage(msg)) continue
      const key = msg.networkId + ':' + msg.entityId
      if (msg.type === CrdtMessageType.PUT_COMPONENT_NETWORK) {
        if (!known.has(key)) known.set(key, new Set())
        known.get(key)!.add(msg.componentId)
      } else if (msg.type === CrdtMessageType.DELETE_ENTITY_NETWORK) known.delete(key)
      else if (msg.type === CrdtMessageType.DELETE_COMPONENT_NETWORK) known.get(key)?.delete(msg.componentId)
    }
  }

  return {
    record,
    replace(chunks: Uint8Array[]) {
      const previous = known
      known = new Map()
      for (const chunk of chunks) record(chunk)
      for (const [entity, id] of Array.from(engine.getEntitiesWith(network))) {
        const key = id.networkId + ':' + id.entityId
        const old = previous.get(key)
        if (!old) continue
        const next = known.get(key)
        if (!next) {
          engine.removeEntity(entity)
          continue
        }
        for (const component of old) {
          if (next.has(component)) continue
          const definition = engine.getComponentOrNull(component)
          if (definition && 'deleteFrom' in definition) definition.deleteFrom(entity)
        }
      }
    }
  }
}
