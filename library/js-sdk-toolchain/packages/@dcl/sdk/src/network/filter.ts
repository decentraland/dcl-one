import type { TransportMessage, IEngine } from '@dcl/ecs'
import {
  EntityUtils,
  RESERVED_STATIC_ENTITIES,
  CrdtMessageType,
  SyncComponents as _SyncComponents,
  NetworkEntity as _NetworkEntity,
  NetworkParent as _NetworkParent
} from '@dcl/ecs'
import { getBuiltParts } from './level-parts'
import { shouldSyncComponent } from './state'

export function syncFilter(engine: IEngine) {
  const NetworkEntity = engine.getComponent(_NetworkEntity.componentId) as typeof _NetworkEntity
  const SyncComponents = engine.getComponent(_SyncComponents.componentId) as typeof _SyncComponents
  const builtParts = getBuiltParts(engine)

  return function (message: Omit<TransportMessage, 'messageBuffer'>) {
    const componentId = (message as any).componentId
    const component = componentId ? engine.getComponentOrNull(componentId) : null
    if (component && !shouldSyncComponent(component)) {
      return false
    }

    const [entityId] = EntityUtils.fromEntityId(message.entityId)

    // filter messages from reserved entities.
    if (entityId < RESERVED_STATIC_ENTITIES) {
      return false
    }

    const network = NetworkEntity.getOrNull(message.entityId)
    // Delete Network Entity Always
    if (
      message.type === CrdtMessageType.DELETE_ENTITY_NETWORK ||
      (network && message.type === CrdtMessageType.DELETE_ENTITY)
    ) {
      return true
    }

    const sync = SyncComponents.getOrNull(message.entityId)
    if (!sync) return false

    // First component
    const fromLevel = builtParts.get(message.entityId)
    if ((message as any).timestamp <= 1) {
      if (!fromLevel) return true
      if (fromLevel.has(componentId)) return false
    }

    if (componentId === NetworkEntity.componentId) {
      return false
    }

    // If there is a change in the network parent or syncComponents we should always sync
    if (componentId === _NetworkParent.componentId || componentId === SyncComponents.componentId) {
      return true
    }

    if (componentId && sync.componentIds.includes(componentId)) {
      return true
    }

    return false
  }
}
