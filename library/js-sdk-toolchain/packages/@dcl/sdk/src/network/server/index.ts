import type { IEngine, Entity, CrdtMessageBody } from '@dcl/ecs'
import {
  CrdtMessageType,
  EntityState,
  ProcessMessageResultType,
  ComponentType,
  PutNetworkComponentOperation
} from '@dcl/ecs'
import * as components from '@dcl/ecs/dist/components'
import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer'
import { CommsMessage } from '../binary-message-bus'
import { chunkCrdtMessages } from '../chunking'
import * as utils from './utils'
import { AUTH_SERVER_PEER_ID, DEBUG_NETWORK_MESSAGES } from '../message-bus-sync'
import { type BinaryMessageBus } from '../binary-message-bus'
import type {
  LastWriteWinElementSetComponentDefinition,
  GrowOnlyValueSetComponentDefinition,
  ComponentDefinition,
  InternalBaseComponent
} from '@dcl/ecs/dist/engine/component'

export const LIVEKIT_MAX_SIZE = 12

// How long after a removal an update of the entity may still be on its way
const LATE_UPDATE_WINDOW_MS = 5000

export interface ServerValidationConfig {
  engine: IEngine
  binaryMessageBus: ReturnType<typeof BinaryMessageBus>
}

/**
 * The engine is to be one built for scenes with an authoritative server, as the SDK's `engine`
 * is (`Engine(undefined, { authoritativePuts: true })`). A plain `Engine()` passes over the
 * server's authoritative puts, so its corrections would never be applied, and maps peers'
 * network messages itself, which this code does outside the engine.
 */
export function createServerValidator(config: ServerValidationConfig) {
  const { engine, binaryMessageBus } = config

  // Initialize components for network operations and transform fixing
  const NetworkEntity = components.NetworkEntity(engine)
  const CreatedBy = components.CreatedBy(engine)
  const NetworkParent = components.NetworkParent(engine)

  const SyncComponents = components.SyncComponents(engine)

  // Server only: when each network entity was removed, oldest first, so that an update a peer sent
  // before it knew does not bring the entity back. Ids are used again (a player's start over when the
  // scene reloads, an enum id is a constant), so this is short-lived, and see `startsOver`.
  const removedAt = new Map<string, number>()
  // Local entities whose removal the engine has yet to apply: their network id is free already
  const leaving = new Set<Entity>()

  function networkKey(network: { networkId: number; entityId: Entity }): string {
    return `${network.networkId}:${network.entityId}`
  }

  function markRemoved(network: { networkId: number; entityId: Entity }): void {
    const now = Date.now()
    for (const [key, time] of removedAt) {
      if (now - time < LATE_UPDATE_WINDOW_MS) break
      removedAt.delete(key)
    }
    const key = networkKey(network)
    removedAt.delete(key)
    removedAt.set(key, now)
  }

  function wasJustRemoved(network: { networkId: number; entityId: Entity }): boolean {
    const time = removedAt.get(networkKey(network))
    return time !== undefined && Date.now() - time < LATE_UPDATE_WINDOW_MS
  }

  function markLeaving(entity: Entity): void {
    for (const it of leaving) {
      if (engine.getEntityState(it) === EntityState.Removed) leaving.delete(it)
    }
    leaving.add(entity)
  }

  /**
   * Whether the message is of a new entity, not a late update of a removed one with the same id:
   * the first write of SyncComponents is sent once, by the peer that syncs the entity, and before
   * the rest of the entity.
   */
  function startsOver(message: utils.NetworkMessage | utils.RegularMessage): boolean {
    return (
      (message.type === CrdtMessageType.PUT_COMPONENT || message.type === CrdtMessageType.PUT_COMPONENT_NETWORK) &&
      message.componentId === SyncComponents.componentId &&
      message.timestamp <= 1
    )
  }

  function runCheck(
    component: InternalBaseComponent<unknown>,
    entity: Entity,
    value: unknown,
    sender: string
  ): boolean {
    const createdBy = CreatedBy.getOrNull(entity)?.address ?? AUTH_SERVER_PEER_ID
    try {
      return !!component.__run_validateBeforeChange(entity, value, sender, createdBy)
    } catch (error) {
      // Always logged: the scene's own code failed, and the change is refused because of it
      console.error(
        `The validateBeforeChange of ${component.componentName} failed for entity ${entity}, so the ${
          value === undefined ? 'removal' : 'change'
        } is refused:`,
        error
      )
      return false
    }
  }

  // Type guard to check if component supports corrections (both LWW and GrowOnlySet)
  function supportsCorrections<T>(
    component: ComponentDefinition<T>
  ): component is LastWriteWinElementSetComponentDefinition<T> | GrowOnlyValueSetComponentDefinition<T> {
    return (
      (component.componentType === ComponentType.LastWriteWinElementSet ||
        component.componentType === ComponentType.GrowOnlyValueSet) &&
      'getCrdtState' in component
    )
  }

  function findExistingNetworkEntity(message: utils.NetworkMessage): Entity | null {
    // Look for existing network entity mapping (don't create new ones)
    for (const [entityId, networkData] of engine.getEntitiesWith(NetworkEntity)) {
      if (
        networkData.networkId === message.networkId &&
        networkData.entityId === message.entityId &&
        // An entity removed here keeps its NetworkEntity, and nothing can be written to it
        engine.getEntityState(entityId) !== EntityState.Removed &&
        !leaving.has(entityId)
      ) {
        return entityId
      }
    }
    // Return null if not found
    return null
  }

  /**
   * What a message can be judged on before an entity is spent mapping it. Anything
   * needing the local entity — the CRDT dry run, the scene's own validator — still
   * happens in validateMessagePermissions afterwards.
   */
  function peerMessageIsEligible(message: utils.NetworkMessage): boolean {
    if (!('componentId' in message)) return true

    const definition = engine.getComponentOrNull(message.componentId)
    if (!definition) return false

    if ('data' in message) {
      try {
        definition.schema.deserialize(new ReadWriteByteBuffer(message.data))
      } catch {
        return false
      }
    }

    return true
  }

  function findOrCreateNetworkEntity(message: utils.NetworkMessage, sender: string, isServer: boolean): Entity {
    // Look for existing network entity mapping first
    const existingEntity = findExistingNetworkEntity(message)

    if (existingEntity) {
      return existingEntity
    }

    // Create new entity and network mapping
    const newEntityId = engine.addEntity()
    NetworkEntity.createOrReplace(newEntityId, {
      networkId: message.networkId,
      entityId: message.entityId
    })

    if (isServer) {
      CreatedBy.createOrReplace(newEntityId, { address: sender })
    }

    DEBUG_NETWORK_MESSAGES() &&
      console.log(`[DEBUG] Created new entity ${newEntityId} for network ${message.networkId}:${message.entityId}`)
    return newEntityId
  }

  function convertNetworkToRegularMessage(
    networkMessage: utils.NetworkMessage,
    localEntityId: Entity,
    forceCorrections = false
  ): (CrdtMessageBody & { messageBuffer: Uint8Array }) | null {
    const buffer = new ReadWriteByteBuffer()

    try {
      // Use the well-tested networkMessageToLocal utility with transform fixing for Unity
      const message = utils.networkMessageToLocal(
        networkMessage,
        localEntityId,
        buffer,
        NetworkParent,
        forceCorrections
      )
      return { ...message, messageBuffer: buffer.toBinary() }
    } catch (error) {
      DEBUG_NETWORK_MESSAGES() && console.error('Error converting network message:', error)
      return null
    }
  }

  function validateMessagePermissions(message: utils.RegularMessage, sender: string, _localEntityId: Entity): boolean {
    // Basic checks
    if (!sender || sender === AUTH_SERVER_PEER_ID) {
      return false // Server shouldn't send messages to itself
    }

    if (message.type === CrdtMessageType.DELETE_ENTITY) {
      // Removing the entity removes each of its components, so each one's check has a say
      for (const definition of engine.componentsIter()) {
        if (!definition.has(message.entityId)) continue
        const component = definition as unknown as InternalBaseComponent<unknown>
        if (
          typeof component.__run_validateBeforeChange !== 'function' ||
          !runCheck(component, message.entityId, undefined, sender)
        ) {
          return false
        }
      }
      return true
    }

    if (message.type === CrdtMessageType.PUT_COMPONENT || message.type === CrdtMessageType.DELETE_COMPONENT) {
      // (the checks are internal to @dcl/ecs, so its published types leave them out)
      const component = engine.getComponentOrNull(message.componentId) as InternalBaseComponent<unknown> | null
      // A component made by hand may not have the checks: a change to it can't be checked, so
      // it is not taken.
      if (
        !component ||
        typeof component.__dry_run_updateFromCrdt !== 'function' ||
        typeof component.__run_validateBeforeChange !== 'function'
      ) {
        return false
      }

      let value: unknown = undefined
      if ('data' in message) {
        try {
          value = component.schema.deserialize(new ReadWriteByteBuffer(message.data))
        } catch {
          return false
        }
      }

      const dryRunCRDT = component.__dry_run_updateFromCrdt(message)
      const validCRDT = [
        ProcessMessageResultType.StateUpdatedData,
        ProcessMessageResultType.StateUpdatedTimestamp,
        ProcessMessageResultType.EntityDeleted
      ].includes(dryRunCRDT)
      return validCRDT && runCheck(component, message.entityId, value, sender)
    }

    // For now, basic validation - in the future this will check component sync permissions
    // TODO: Check if sender owns the entity
    // TODO: Check component sync mode ('all' | 'owner' | 'server')
    // TODO: Run component custom validation
    return true
  }

  function broadcastBatchedMessages(messages: utils.NetworkMessage[], excludeSender: string) {
    if (messages.length === 0) return

    // Build the complete buffer with all messages
    const networkBuffer = new ReadWriteByteBuffer()
    for (const message of messages) {
      // Skip oversized messages upfront
      if (message.messageBuffer.byteLength / 1024 > LIVEKIT_MAX_SIZE) {
        console.error(
          `Message too large (${message.messageBuffer.byteLength} bytes), skipping message from ${excludeSender}`
        )
        continue
      }
      networkBuffer.writeBuffer(message.messageBuffer, false)
    }

    // Use the chunking function to split into proper chunks
    const chunks = chunkCrdtMessages(networkBuffer.toBinary(), LIVEKIT_MAX_SIZE)

    for (const chunk of chunks) {
      binaryMessageBus.emit(CommsMessage.CRDT, chunk)
    }
    DEBUG_NETWORK_MESSAGES() &&
      console.log(`Total: ${messages.length} messages in ${chunks.length} chunks from ${excludeSender}`)
  }

  function sendCorrectionToSender(networkMessage: utils.NetworkMessage, sender: string, localEntityId: Entity) {
    try {
      // Only handle component messages (PUT/DELETE), not entity deletion
      if (networkMessage.type === CrdtMessageType.DELETE_ENTITY_NETWORK) {
        // The sender still has the entity: it waits for the server before it removes one
        return
      }

      // Safe to access componentId and timestamp now
      const component = engine.getComponent(networkMessage.componentId)

      // Only proceed if component supports authoritative messages (LWW or GrowOnlySet)
      if (!supportsCorrections(component)) {
        DEBUG_NETWORK_MESSAGES() && console.log('[AUTHORITATIVE] Component does not support authoritative messages')
        return
      }

      const serverCRDTState = component.getCrdtState(localEntityId)

      if (serverCRDTState) {
        // Create authoritative message using PUT_COMPONENT_NETWORK
        // Each client will convert this to AUTHORITATIVE_PUT_COMPONENT with proper entity mapping
        const correctionBuffer = new ReadWriteByteBuffer()
        PutNetworkComponentOperation.write(
          networkMessage.entityId, // Use original network entity ID
          serverCRDTState.timestamp,
          networkMessage.componentId,
          networkMessage.networkId,
          serverCRDTState.data,
          correctionBuffer
        )
        // Send authoritative message directly to the sender
        binaryMessageBus.emit(CommsMessage.CRDT_AUTHORITATIVE, correctionBuffer.toBinary(), [sender])

        DEBUG_NETWORK_MESSAGES() &&
          console.log(
            `[AUTHORITATIVE] Sent authoritative message to ${sender} for entity ${localEntityId} component ${networkMessage.componentId} with timestamp ${networkMessage.timestamp}`
          )
      }
    } catch (error) {
      DEBUG_NETWORK_MESSAGES() && console.error('Error sending correction:', error)
    }
  }

  return {
    findExistingNetworkEntity,
    // transform Network messages to CRDT Common Messages.
    processClientMessages: function processClientMessages(value: Uint8Array, sender: string, forceCorrections = false) {
      // console.log(`[CLIENT] Processing message from ${sender}, ${value.length} bytes`)

      // Collect all regular messages in a single buffer for batched application
      const combinedBuffer = new ReadWriteByteBuffer()

      // Clients process network messages from server and convert them to regular messages
      for (const message of utils.readMessages(value)) {
        // Only process network messages in client message handler
        if (utils.isNetworkMessage(message)) {
          const networkMessage = message as utils.NetworkMessage

          const isRemoval = networkMessage.type === CrdtMessageType.DELETE_ENTITY_NETWORK
          // Find or create network entity mapping
          const localEntityId = isRemoval
            ? findExistingNetworkEntity(networkMessage)
            : findOrCreateNetworkEntity(networkMessage, sender, false)
          if (localEntityId === null) continue

          // Convert network message to regular message or correction message
          const regularMessage = convertNetworkToRegularMessage(networkMessage, localEntityId, forceCorrections)
          if (isRemoval) markLeaving(localEntityId)

          if (regularMessage?.messageBuffer.byteLength) {
            combinedBuffer.writeBuffer(regularMessage.messageBuffer, false)
          }
        }
      }
      return combinedBuffer.toBinary()
    },
    // Sever Code: process message, handle permissions, and broadcast if needed.
    processServerMessages: function processServerMessages(value: Uint8Array, sender: string) {
      // console.log(`[SERVER] Processing message from ${sender}, ${value.length} bytes`)

      // Collect all valid messages for batched broadcasting
      const messagesToBroadcast: utils.NetworkMessage[] = []
      const regularMessagesBuffer = new ReadWriteByteBuffer()

      // The removals of entities the server does not have, to give back to the sender
      const nothingToRemove = new ReadWriteByteBuffer()

      for (const message of utils.readMessages(value)) {
        try {
          // Only process network messages in server message handler
          if (utils.isNetworkMessage(message)) {
            const networkMessage = message as utils.NetworkMessage
            const isRemoval = networkMessage.type === CrdtMessageType.DELETE_ENTITY_NETWORK

            const existingEntity = findExistingNetworkEntity(networkMessage)

            if (existingEntity === null) {
              if (isRemoval) {
                // There is nothing to remove here, and the sender waits for the answer to remove its own
                nothingToRemove.writeBuffer(networkMessage.messageBuffer, false)
                continue
              }
              if (wasJustRemoved(networkMessage) && !startsOver(networkMessage)) continue
            }

            // 0. Refuse what is already unusable before an entity is spent on it. A peer
            // sending unique (networkId, entityId) pairs it knows will be refused would
            // otherwise drain the range one refusal at a time. A pair already mapped takes
            // the normal path, so its sender still gets the correction it is owed.
            if (existingEntity === null && !peerMessageIsEligible(networkMessage)) {
              continue
            }

            // 1. Find or create network entity mapping
            const localEntityId = existingEntity ?? findOrCreateNetworkEntity(networkMessage, sender, true)

            // 2. Convert network message to regular message and collect for local application
            const regularMessage = convertNetworkToRegularMessage(networkMessage, localEntityId)

            // 3. Basic permission validation.
            if (!regularMessage || !validateMessagePermissions(regularMessage as any, sender, localEntityId)) {
              // Send correction back to sender with server's authoritative state
              sendCorrectionToSender(networkMessage, sender, localEntityId)
              continue
            }

            // 4. Collect valid message for batched broadcasting
            if (isRemoval) {
              markRemoved(networkMessage)
              markLeaving(localEntityId)
            }
            messagesToBroadcast.push(networkMessage)

            if (regularMessage?.messageBuffer.byteLength) {
              regularMessagesBuffer.writeBuffer(regularMessage.messageBuffer, false)
            }
          }
        } catch (error) {
          DEBUG_NETWORK_MESSAGES() && console.error('Error processing server message:', error)
        }
      }
      if (sender && sender !== AUTH_SERVER_PEER_ID) {
        for (const chunk of chunkCrdtMessages(nothingToRemove.toBinary(), LIVEKIT_MAX_SIZE)) {
          binaryMessageBus.emit(CommsMessage.CRDT, chunk, [sender])
        }
      }
      // Batch broadcast all valid messages together
      broadcastBatchedMessages(messagesToBroadcast, sender)
      return regularMessagesBuffer.toBinary()
    },
    // engine changes that needs to be broadcasted.
    convertRegularToNetworkMessage: function convertRegularToNetworkMessage(
      regularMessages: Uint8Array | Uint8Array[],
      isServer = false
    ): Uint8Array[] {
      // Everything of the tick is put in order before it is split into packets: the removals, for an id
      // that is used again at once, and then what tells a new entity (see `startsOver`)
      const removals = new ReadWriteByteBuffer()
      const newEntities = new ReadWriteByteBuffer()
      const updates = new ReadWriteByteBuffer()

      // First pass: Convert all regular messages to network format and group them into one big buffer
      for (const buffer of [regularMessages].flat()) {
        for (const message of utils.readMessages(buffer)) {
          // Only convert regular messages that have network data
          const networkData = NetworkEntity.getOrNull(message.entityId)
          if (!networkData || utils.isNetworkMessage(message)) continue

          if (message.type === CrdtMessageType.DELETE_ENTITY) {
            // Only the server's own removals are final: it may refuse a client's
            if (isServer) markRemoved(networkData)
            utils.localMessageToNetwork(message, networkData, removals)
          } else {
            utils.localMessageToNetwork(message, networkData, startsOver(message) ? newEntities : updates)
          }
        }
      }
      const groupedBuffer = new ReadWriteByteBuffer()
      for (const group of [removals, newEntities, updates]) groupedBuffer.writeBuffer(group.toBinary(), false)

      // Second pass: Use the new chunking function that respects message boundaries
      const totalData = groupedBuffer.toBinary()
      return chunkCrdtMessages(totalData, LIVEKIT_MAX_SIZE)
    }
  }
}
