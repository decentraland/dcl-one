import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer'
import type { CrdtMessageHeader, Entity, IEngine, INetowrkEntity, ComponentDefinition } from '@dcl/ecs'
import {
  CrdtMessageProtocol,
  CrdtMessageType,
  DeleteComponent,
  DeleteComponentNetwork,
  PutComponentOperation,
  PutNetworkComponentOperation,
  SyncComponents as _SyncComponents,
  NetworkEntity as _NetworkEntity,
  NetworkParent as _NetworkParent,
  VideoEvent,
  AudioEvent,
  EngineInfo,
  GltfContainerLoadingState,
  PhysicsCombinedForce,
  PhysicsCombinedImpulse,
  PointerEventsResult,
  RaycastResult,
  RealmInfo,
  TweenState,
  UiDropdown,
  UiDropdownResult,
  UiInput,
  UiInputResult,
  UiText,
  UiTransform,
  TriggerAreaResult
} from '@dcl/ecs'
import { LIVEKIT_MAX_SIZE } from '@dcl/ecs/dist/systems/crdt'
import { getBuiltParts } from './level-parts'

export const NOT_SYNC_COMPONENTS: ComponentDefinition<unknown>[] = [
  VideoEvent,
  TweenState,
  AudioEvent,
  EngineInfo,
  GltfContainerLoadingState,
  PhysicsCombinedForce,
  PhysicsCombinedImpulse,
  PointerEventsResult,
  RaycastResult,
  RealmInfo,
  UiDropdown,
  UiDropdownResult,
  UiInput,
  UiInputResult,
  UiTransform,
  UiText,
  TriggerAreaResult
]

export const NOT_SYNC_COMPONENTS_IDS = NOT_SYNC_COMPONENTS.map(($) => $.componentId)
export const NOT_SYNC_COMPONENTS_NAMES: string[] = [
  'asset-packs::Script', // ComponentName from: https://github.com/decentraland/asset-packs/blob/main/src/enums.ts
  'asset-packs::ActionTypes'
]

export function shouldSyncComponent(component: ComponentDefinition<unknown>): boolean {
  return !(
    NOT_SYNC_COMPONENTS_IDS.includes(component.componentId) ||
    NOT_SYNC_COMPONENTS_NAMES.includes(component.componentName)
  )
}

export function getDesyncedComponents(engine: IEngine): ComponentDefinition<unknown>[] {
  return [...NOT_SYNC_COMPONENTS, ...NOT_SYNC_COMPONENTS_NAMES.map(($) => engine.getComponentOrNull($))].filter(
    Boolean
  ) as ComponentDefinition<unknown>[]
}

export function engineToCrdt(engine: IEngine): Uint8Array[] {
  const crdtBuffer = new ReadWriteByteBuffer()
  const networkBuffer = new ReadWriteByteBuffer()
  const NetworkEntity = engine.getComponent(_NetworkEntity.componentId) as INetowrkEntity
  const SyncComponents = engine.getComponent(_SyncComponents.componentId) as typeof _SyncComponents
  const builtParts = getBuiltParts(engine)
  const chunks: Uint8Array[] = []

  /** Whether peers have this of a loaded level already, as they make its parts themselves. */
  function isKnown(entity: Entity, componentId: number, timestamp: number): boolean {
    const fromLevel = builtParts.get(entity)
    if (!fromLevel) return false
    if (timestamp <= 1 && fromLevel.has(componentId)) return true
    if (componentId === _NetworkParent.componentId || componentId === SyncComponents.componentId) return false
    return !SyncComponents.getOrNull(entity)?.componentIds.includes(componentId)
  }

  for (const itComponentDefinition of engine.componentsIter()) {
    if (!shouldSyncComponent(itComponentDefinition)) {
      continue
    }
    itComponentDefinition.dumpCrdtStateToBuffer(crdtBuffer, (entity) => {
      const isNetworkEntity = NetworkEntity.has(entity)
      return isNetworkEntity
    })
  }

  let header: CrdtMessageHeader | null
  while ((header = CrdtMessageProtocol.getHeader(crdtBuffer))) {
    if (header.type === CrdtMessageType.PUT_COMPONENT) {
      const message = PutComponentOperation.read(crdtBuffer)!
      const networkEntity = NetworkEntity.getOrNull(message.entityId)

      // Check if adding this message would exceed the size limit
      const currentBufferSize = networkBuffer.currentWriteOffset()
      const messageSize = message.data.byteLength

      if ((currentBufferSize + messageSize) / 1024 > LIVEKIT_MAX_SIZE) {
        // If the current buffer has content, save it as a chunk
        if (currentBufferSize > 0) {
          chunks.push(networkBuffer.toCopiedBinary())
          networkBuffer.resetBuffer()
        }

        // If the message itself is larger than the limit, we need to handle it specially
        // For now, we'll skip it to prevent infinite loops
        if (messageSize / 1024 > LIVEKIT_MAX_SIZE) {
          console.error(
            `Message too large (${messageSize} bytes), skipping component ${message.componentId} for entity ${message.entityId}`
          )
          continue
        }
      }

      if (networkEntity && !isKnown(message.entityId, message.componentId, message.timestamp)) {
        PutNetworkComponentOperation.write(
          networkEntity.entityId,
          message.timestamp,
          message.componentId,
          networkEntity.networkId,
          message.data,
          networkBuffer
        )
      }
    } else if (header.type === CrdtMessageType.DELETE_COMPONENT) {
      const { entityId, componentId, timestamp } = DeleteComponent.read(crdtBuffer)!
      const networkEntity = NetworkEntity.getOrNull(entityId)
      // Only the parts of a level are made again with the component that is gone here
      if (networkEntity && builtParts.has(entityId) && !isKnown(entityId, componentId, timestamp)) {
        if (networkBuffer.currentWriteOffset() / 1024 > LIVEKIT_MAX_SIZE) {
          chunks.push(networkBuffer.toCopiedBinary())
          networkBuffer.resetBuffer()
        }
        DeleteComponentNetwork.write(
          networkEntity.entityId,
          componentId,
          timestamp,
          networkEntity.networkId,
          networkBuffer
        )
      }
    } else {
      crdtBuffer.incrementReadOffset(header.length)
    }
  }

  // Add any remaining data as the final chunk
  if (networkBuffer.currentWriteOffset() > 0) {
    chunks.push(networkBuffer.toBinary())
  }

  return chunks
}
