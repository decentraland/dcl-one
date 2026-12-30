import type { Entity } from '../../engine/entity'
import { EntityState, MAX_U16, RESERVED_STATIC_ENTITIES } from '../../engine/entity'
import type { ComponentDefinition } from '../../engine'
import type { PreEngine } from '../../engine/types'
import { ReadWriteByteBuffer } from '../../serialization/ByteBuffer'
import {
  AppendValueOperation,
  CrdtMessageProtocol,
  DeleteComponentNetwork,
  DeleteEntityNetwork
} from '../../serialization/crdt'
import { DeleteComponent } from '../../serialization/crdt/deleteComponent'
import { DeleteEntity } from '../../serialization/crdt/deleteEntity'
import { PutComponentOperation } from '../../serialization/crdt/putComponent'
import type { CrdtMessageHeader, CrdtMessage } from '../../serialization/crdt/types'
import { CrdtMessageType } from '../../serialization/crdt/types'
import type { BuiltWith, NativeCore, NativeReceiving, ReceiveMessage, Transport } from './types'
import { authoritativeCrdtSceneSystem } from './authoritative'
import { listedComponents } from './listed'
import { networkParents } from './network-parents'
import { PutNetworkComponentOperation } from '../../serialization/crdt/network/putComponentNetwork'
import { componentNumberFromName } from '../../components/component-number'
import {
  NetworkEntity as defineNetworkEntity,
  NetworkParent as defineNetworkParent,
  Transform as defineTransform
} from '../../components'
import type { INetowrkEntityType } from '../../components/types'
import * as networkUtils from '../../serialization/crdt/network/utils'

// NetworkMessages can only have a MAX_SIZE of 12kb. So we need to send it in chunks.
export const LIVEKIT_MAX_SIZE = 12

/**
 * @public
 */
export type OnChangeFunction = (
  entity: Entity,
  operation: CrdtMessageType,
  component?: ComponentDefinition<any>,
  componentValue?: any
) => void

/**
 * A message to send on to the transports. `localEntityId` is the entity here that a message a
 * transport brought was applied to. It is kept because a peer names an entity by a number of
 * its own, which can be any other entity here, and `NetworkEntity`, which says which one is
 * meant, is gone by the time of the send when the entity was removed in the same tick.
 */
type OutgoingMessage = ReceiveMessage & { localEntityId?: Entity }

/**
 * Whether peers call it by a name that `@dcl/sdk/levels` gives: a part of a loaded level, or what a
 * copy hangs from. No entity that a scene shares itself has one. Scripts of a level read where a
 * part is in the world, so its Transform has the parent's number here, and not a peer's or none.
 */
const isOfLevel = (network: INetowrkEntityType | null): boolean =>
  !!network && network.networkId !== 0 && (network.entityId & MAX_U16) < RESERVED_STATIC_ENTITIES

/**
 * What the renderer was last told of the Transform of an entity that has, or had, a network
 * parent. The renderer is told of a new parent also when the Transform itself is as it was, and
 * takes that only with a newer timestamp than it has. Peers must not see that timestamp, as it
 * would compete with those of their own changes, so it is kept between this scene and its
 * renderer: `ahead` is how much is added to the timestamps of the entity's Transform on the
 * way to the renderer, and taken off again on the way back.
 */
type RenderedChild = {
  /** The parent, a local entity. 0: none. */
  parent: Entity
  ahead: number
  /**
   * How many more replies with another parent are taken to have crossed the last change of
   * parent, which is then sent again. After those it is the renderer that will not have it.
   */
  crossings: number
}

const NO_PARENT = 0 as Entity
const MAX_CROSSINGS = 2

/**
 * @internal
 */
export function crdtSceneSystem(
  engine: PreEngine,
  onProcessEntityComponentChange: OnChangeFunction | null,
  acceptNativeCore: boolean = false,
  builtWith?: BuiltWith
) {
  // an engine for a bundle of the SDK for scenes with an authoritative server has that SDK's
  // system, which has none of the components and none of the network logic below
  if (builtWith?.authoritativePuts) {
    return authoritativeCrdtSceneSystem(engine, onProcessEntityComponentChange, acceptNativeCore, builtWith)
  }
  const transports: Transport[] = []
  // the native core of the transport that brought one, when this engine takes it
  let core: NativeCore | undefined
  let coreTransport: Transport | undefined
  // the core, when it also keeps what the engine sends back and deals with what it can of it
  let receiving: NativeReceiving | undefined
  let coreTransportId = 0

  // Components that we used on this system
  const NetworkEntity = defineNetworkEntity(engine)
  const NetworkParent = defineNetworkParent(engine)
  const Transform = defineTransform(engine)
  // The other component that makes an entity one other peers know of. An engine has it only
  // once something asks for it, so it is looked for by number and never defined here.
  const syncComponents = componentNumberFromName('core-schema::Sync-Components')

  // Messages that we received at transport.onMessage waiting to be processed
  const receivedMessages: ReceiveMessage[] = []
  // Messages already processed by the engine but that we need to broadcast to other transports.
  const broadcastMessages: OutgoingMessage[] = []
  // The entities whose Transform the renderer is told of with a parent peers know of
  const rendered = new Map<Entity, RenderedChild>()
  // The newest timestamp a renderer and this scene have told each other for the Transform of
  // each entity peers know of, as it is here
  const transformTimes = new Map<Entity, number>()
  // The children whose last change of parent has crossed a reply of the renderer's
  const crossed = new Set<Entity>()
  const parents = networkParents(engine, NetworkEntity, NetworkParent)

  /**
   * Reads a chunk of binary messages and adds all the valid
   * Component Operation Messages to `messages`
   * @param chunkMessage A chunk of binary messages
   * @param transportId tranport id to identiy messages
   */
  function readChunkMessage(chunkMessage: Uint8Array, transportId: number, messages: ReceiveMessage[]) {
    const buffer = new ReadWriteByteBuffer(chunkMessage)

    let header: CrdtMessageHeader | null
    while ((header = CrdtMessageProtocol.getHeader(buffer))) {
      const offset = buffer.currentReadOffset()
      let message: CrdtMessage | undefined = undefined
      if (header.type === CrdtMessageType.DELETE_COMPONENT) {
        message = DeleteComponent.read(buffer)!
      } else if (header.type === CrdtMessageType.DELETE_COMPONENT_NETWORK) {
        message = DeleteComponentNetwork.read(buffer)!
      } else if (header.type === CrdtMessageType.PUT_COMPONENT) {
        message = PutComponentOperation.read(buffer)!
      } else if (header.type === CrdtMessageType.PUT_COMPONENT_NETWORK) {
        message = PutNetworkComponentOperation.read(buffer)!
      } else if (header.type === CrdtMessageType.DELETE_ENTITY) {
        message = DeleteEntity.read(buffer)!
      } else if (header.type === CrdtMessageType.DELETE_ENTITY_NETWORK) {
        message = DeleteEntityNetwork.read(buffer)!
      } else if (header.type === CrdtMessageType.APPEND_VALUE) {
        message = AppendValueOperation.read(buffer)!
        // Unknown message, we skip it
      } else {
        // consume the message
        buffer.incrementReadOffset(header.length)
      }
      if (message) {
        messages.push({
          ...message,
          transportId,
          messageBuffer: buffer.buffer().subarray(offset, buffer.currentReadOffset())
        })
      }
    }
  }

  /**
   *
   * @param transportId tranport id to identiy messages
   * @returns a function to process received messages
   */
  function parseChunkMessage(transportId: number) {
    /**
     * Receives a chunk of binary messages and stores all the valid
     * Component Operation Messages at messages queue
     * @param chunkMessage A chunk of binary messages
     */
    return function parseChunkMessage(chunkMessage: Uint8Array) {
      const waiting = receivedMessages.length
      readChunkMessage(chunkMessage, transportId, receivedMessages)
      // a core that receives has a queue of its own, and is told where these come in it
      if (receiving && receivedMessages.length > waiting) receiving.mark(receivedMessages.length - waiting)
    }
  }

  /**
   * Return and clear the messaes queue
   * @returns messages recieved by the transport to process on the next tick
   */
  function getMessages<T = unknown>(value: T[]) {
    const messagesToProcess = value.splice(0, value.length)
    return messagesToProcess
  }

  /**
   * Find the local entityId associated to the network component message.
   * It's a mapping Network -> to Local
   * If it's not a network message, return the entityId received by the message
   */
  function findNetworkId(msg: { entityId: Entity; networkId?: number }): {
    entityId: Entity
    network?: INetowrkEntityType
  } {
    const hasNetworkId = 'networkId' in msg

    if (hasNetworkId) {
      for (const [entityId, network] of engine.getEntitiesWith(NetworkEntity)) {
        if (network.networkId === msg.networkId && network.entityId === msg.entityId) {
          return { entityId, network }
        }
      }
    }

    return { entityId: msg.entityId }
  }

  function isNetworkChild(entity: Entity): boolean {
    return NetworkParent.has(entity) && NetworkEntity.has(entity)
  }

  /** Whether the message about the entity's Transform is newer than any before. */
  function keepTransformTime(entity: Entity, message: ReceiveMessage): boolean {
    if (!('timestamp' in message) || message.timestamp <= (transformTimes.get(entity) ?? 0)) return false
    transformTimes.set(entity, message.timestamp)
    return true
  }

  /** Whether the component says what peers call an entity, or its parent (`parents.changed`). */
  function isNetworkName({ componentId }: ComponentDefinition<unknown>): boolean {
    return componentId === NetworkEntity.componentId || componentId === NetworkParent.componentId
  }

  /** Peers know the parent by its name, so nothing changes for them. */
  function giveLocalParent(child: Entity) {
    const transform = Transform.getOrNull(child)
    const parent = parents.find(child)
    if (!transform || (transform.parent ?? NO_PARENT) === (parent ?? NO_PARENT)) return
    Transform.__setLocally?.(child, { ...transform, parent })
  }

  /**
   * Finds the parent the renderer is to have for each child this tick's messages are about and
   * each that may have another one. Answers with the messages for those with a new parent and no
   * message of their own to bring it.
   *
   * A network parent may not have arrived yet, or have been removed. The number peers have for
   * it is never the answer, as it can be any other entity here. To the renderer such a child has
   * no parent, which is also what it makes of a child whose parent was removed.
   */
  function updateRenderedParents(messages: OutgoingMessage[]): Uint8Array {
    const written = new Set<Entity>()
    const newer = new Set<Entity>()
    const children = new Set<Entity>(crossed)
    for (const message of messages) {
      if (!('componentId' in message) || message.componentId !== Transform.componentId) continue
      // (what a renderer said is not said back to it)
      if (isRenderer(message.transportId)) continue
      const entity = message.localEntityId ?? message.entityId
      written.add(entity)
      if (!NetworkEntity.has(entity) && !rendered.has(entity)) continue
      if (keepTransformTime(entity, message)) newer.add(entity)
      if (rendered.has(entity) || NetworkParent.has(entity)) children.add(entity)
    }
    const affected = parents.takeAffected()
    for (const child of affected) children.add(child)

    const buffer = new ReadWriteByteBuffer()
    // a core that writes the component has the timestamps, and gives those of every entity
    const transformCore = Transform.__nativeCore?.()
    let timestamps: Map<number, number> | undefined
    for (const child of children) {
      // One that has no Transform now has its parent noted all the same: a reply of the
      // renderer's that is on its way can bring the Transform back, with the parent from before.
      const transform = Transform.getOrNull(child)
      const inTransform = transform?.parent ?? NO_PARENT
      const isChild = isNetworkChild(child)
      const parent = isChild ? (parents.find(child) ?? NO_PARENT) : inTransform
      let last = rendered.get(child)
      if (!last) {
        if (!isChild) continue
        // what the renderer has of it, if anything, is the Transform as it is
        last = { parent: inTransform, ahead: 0, crossings: 0 }
        rendered.set(child, last)
        // The timestamps in the renderer's messages for it are not this scene's from now on, so
        // a core that receives is to hand those back, as it does for an entity not in use.
        receiving?.removed(child)
      }
      if (last.parent !== parent) last.crossings = MAX_CROSSINGS
      else if (!crossed.has(child)) continue
      last.parent = parent
      if (written.has(child)) {
        if (!newer.has(child)) last.ahead++
        continue
      }
      if (!transform) continue
      const timestamp = transformCore
        ? (timestamps ??= new Map(transformCore.timestamps(Transform.componentId))).get(child)
        : Transform.getCrdtState?.(child)?.timestamp
      if (timestamp === undefined) continue
      last.ahead++
      const message = { type: CrdtMessageType.PUT_COMPONENT, entityId: child } as ReceiveMessage
      const data = networkUtils.fixTransformParent(message, transform, parent)
      PutComponentOperation.write(child, timestamp + last.ahead, Transform.componentId, data, buffer)
    }
    // (after the renderer's messages are worked out from what the Transforms had)
    for (const child of affected) if (isOfLevel(NetworkEntity.getOrNull(child))) giveLocalParent(child)
    crossed.clear()
    return buffer.toBinary()
  }

  /**
   * The entities the renderer reserves (the root, the player, the camera and the avatars) are
   * the renderer's to change: a message for one is taken only from a transport that says it
   * may change those (`allowReservedEntities`), which the renderer's does.
   */
  function isTrustedForReservedEntities(transportId: number | undefined): boolean {
    return transportId !== undefined && !!transports[transportId]?.allowReservedEntities
  }

  function isRenderer(transportId: number | undefined): boolean {
    return transportId !== undefined && transports[transportId]?.type === 'renderer'
  }

  /**
   * Makes of the renderer's message for the Transform of `child` one with this scene's
   * timestamp and without the parent that only the renderer was told of.
   */
  function readFromRenderer(msg: ReceiveMessage, child: Entity, last: RenderedChild) {
    if (msg.type !== CrdtMessageType.PUT_COMPONENT && msg.type !== CrdtMessageType.DELETE_COMPONENT) return
    msg.timestamp -= last.ahead
    if (msg.type === CrdtMessageType.PUT_COMPONENT) {
      const parent = Transform.schema.deserialize(new ReadWriteByteBuffer(msg.data)).parent ?? NO_PARENT
      const isAsTold = parent === last.parent
      if (isAsTold) {
        last.crossings = 0
      } else if (last.crossings > 0) {
        last.crossings--
        crossed.add(child)
      }
      // The parent it was told of is not the Transform's, nor is one from before: what the
      // Transform has here stays. Any other is the renderer's own doing.
      if (isAsTold || crossed.has(child)) {
        msg.data = networkUtils.fixTransformParent(msg, undefined, Transform.getOrNull(child)?.parent)
      }
    }
    // what a transport other than this SDK's two is given
    const buffer = new ReadWriteByteBuffer()
    if (msg.type === CrdtMessageType.PUT_COMPONENT) {
      PutComponentOperation.write(child, msg.timestamp, msg.componentId, msg.data, buffer)
    } else {
      DeleteComponent.write(child, msg.componentId, msg.timestamp, buffer)
    }
    msg.messageBuffer = buffer.toBinary()
  }

  /**
   * This fn will be called on every tick.
   * Process all the messages queue received by the transport
   */
  async function receiveMessages() {
    const entitiesShouldBeCleaned: Entity[] = []

    if (receiving) {
      // The engine's replies are with the core, which deals with what it can of them and
      // answers with what is left to here, in the order everything arrived: bytes of the
      // engine's to read as ever, or how many of the messages read here come next.
      const alone = transports.every((transport) => transport === coreTransport || transport.type === 'network')
      const handedBack: ReceiveMessage[] = []
      for (let next = receiving.next(alone); next !== undefined; next = receiving.next(alone)) {
        if (typeof next === 'number') {
          for (const msg of receivedMessages.splice(0, next)) receiveMessage(msg, entitiesShouldBeCleaned)
        } else {
          readChunkMessage(next, coreTransportId, handedBack)
          for (const msg of handedBack.splice(0, handedBack.length)) receiveMessage(msg, entitiesShouldBeCleaned)
        }
      }
    }
    for (const msg of getMessages(receivedMessages)) receiveMessage(msg, entitiesShouldBeCleaned)

    // the last stage of the syncrhonization is to delete the entities
    for (const entity of entitiesShouldBeCleaned) {
      for (const definition of engine.componentsIter()) {
        // TODO: check this with pato/pravus
        definition.entityDeleted(entity, true)
      }
      engine.entityContainer.updateRemovedEntity(entity)
      receiving?.removed(entity)
      // which removes every earlier version of the entity too, and those were not told
      if (entity > MAX_U16) core?.input?.deleted()
      onProcessEntityComponentChange && onProcessEntityComponentChange(entity, CrdtMessageType.DELETE_ENTITY)
    }
  }

  /**
   * Process one message received by a transport. An entity it removes is added to
   * `entitiesShouldBeCleaned`, to be cleaned when every message has been processed.
   */
  function receiveMessage(msg: ReceiveMessage, entitiesShouldBeCleaned: Entity[]) {
    let { entityId, network } = findNetworkId(msg)
    // We receive a new Entity. Create the localEntity and map it to the NetworkEntity component
    if (networkUtils.isNetworkMessage(msg) && !network) {
      entityId = engine.addEntity()
      network = { entityId: msg.entityId, networkId: msg.networkId }
      NetworkEntity.createOrReplace(entityId, network)
      parents.changed(entityId)
    }
    if (msg.type === CrdtMessageType.DELETE_ENTITY || msg.type === CrdtMessageType.DELETE_ENTITY_NETWORK) {
      // (a reserved entity is removed only by a transport that may change those)
      const isReserved = engine.entityContainer.getEntityState(entityId) === EntityState.Reserved
      if (isReserved && !isTrustedForReservedEntities(msg.transportId)) return
      entitiesShouldBeCleaned.push(entityId)
      broadcastMessages.push({ ...msg, localEntityId: entityId })
    } else {
      const entityState = engine.entityContainer.getEntityState(entityId)

      // Skip updates from removed entityes
      if (entityState === EntityState.Removed) return

      // A message for a reserved entity from a transport that may not change those is dropped
      // before anything is made of it: its timestamp is not kept, and it is not passed on to
      // the other transports, the renderer's among them.
      if (entityState === EntityState.Reserved && !isTrustedForReservedEntities(msg.transportId)) return

      // Entities with unknown entities should update its entity state
      if (entityState === EntityState.Unknown) {
        engine.entityContainer.updateUsedEntity(entityId)
        // which removes every earlier version of the entity, with nothing said to its components
        if (entityId > MAX_U16) core?.input?.deleted()
      }
      // A core that receives deals with the engine's later messages for this entity itself:
      // those of a reserved entity only if the engine's transport is one that may change them.
      // Those for a child whose timestamps the renderer has as other ones stay this system's.
      const isTrusted = entityState !== EntityState.Reserved || isTrustedForReservedEntities(coreTransportId)
      if (isTrusted && !rendered.has(entityId)) {
        receiving?.used(entityId)
      }

      const component = engine.getComponentOrNull(msg.componentId)

      /* istanbul ignore else */
      if (component) {
        const last = component.componentId === Transform.componentId ? rendered.get(entityId) : undefined
        if (last && isRenderer(msg.transportId)) readFromRenderer(msg, entityId, last)
        if (
          msg.type === CrdtMessageType.PUT_COMPONENT &&
          component.componentId === Transform.componentId &&
          NetworkEntity.has(entityId) &&
          NetworkParent.has(entityId)
        ) {
          msg.data = networkUtils.fixTransformParent(msg)
        }
        if (
          (msg.type === CrdtMessageType.PUT_COMPONENT || msg.type === CrdtMessageType.PUT_COMPONENT_NETWORK) &&
          component.componentId === Transform.componentId &&
          isOfLevel(NetworkEntity.getOrNull(entityId)) &&
          // (without a network parent the renderer has the parent that the Transform has here)
          (NetworkParent.has(entityId) || !isRenderer(msg.transportId))
        ) {
          msg.data = networkUtils.fixTransformParent(msg, undefined, parents.find(entityId))
        }
        const [conflictMessage, value] = component.updateFromCrdt({ ...msg, entityId })
        if (!conflictMessage) {
          // Add message to transport queue to be processed by others transports
          broadcastMessages.push({ ...msg, localEntityId: entityId })
          if (isNetworkName(component)) parents.changed(entityId)
          if (component.componentId === Transform.componentId && isRenderer(msg.transportId)) {
            if (transformTimes.has(entityId)) keepTransformTime(entityId, msg)
          }
          onProcessEntityComponentChange && onProcessEntityComponentChange(entityId, msg.type, component, value)
        }
      } else {
        // TODO: test this line, it is fundammental to make the editor work
        broadcastMessages.push({ ...msg, localEntityId: entityId })
      }
    }
  }

  /**
   * With a native core and nothing but its transport to feed, the core writes and sends the
   * components it has taken, and only the rest are written here. Entities known to other
   * peers are the one thing the core's transport needs rewritten, so they rule this out, and
   * so does one that was a child of theirs, whose timestamps the renderer has as other ones.
   */
  function coreSendsAlone() {
    if (!core || transports.length !== 1 || rendered.size > 0) return false
    for (const _ of NetworkEntity.iterator()) return false
    return true
  }

  /**
   * With the SDK's own network transport beside the core's, the entities other peers know
   * about are the only ones both transports are told of, and the only ones whose messages are
   * rewritten on the way. Those are written out here as before, and the core sends the rest.
   * Any other kind of transport may want every message, so then there is no such split.
   */
  function entitiesSharedWithPeers(): Set<Entity> | undefined {
    if (!core || transports.some((transport) => transport !== coreTransport && transport.type !== 'network')) {
      return undefined
    }
    const shared = new Set<Entity>(rendered.keys())
    for (const [entity] of NetworkEntity.iterator()) shared.add(entity)
    const SyncComponents = engine.getComponentOrNull(syncComponents)
    if (SyncComponents) for (const [entity] of SyncComponents.iterator()) shared.add(entity)
    return shared
  }

  // what is kept of the engine's components from tick to tick
  const { components, changed, remaining, offered, coreWrites, tellPending, quiet } = listedComponents(engine)

  // What the core wrote comes back only for a component with onChange callbacks waiting.
  function reportWrittenByCore(written: number[]) {
    if (!onProcessEntityComponentChange) return
    for (let at = 0; at < written.length; at += 3) {
      const component = engine.getComponentOrNull(written[at])
      const entity = written[at + 1] as Entity
      if (!component) continue
      if (written[at + 2]) {
        onProcessEntityComponentChange(entity, CrdtMessageType.PUT_COMPONENT, component, component.get(entity))
      } else {
        onProcessEntityComponentChange(entity, CrdtMessageType.DELETE_COMPONENT, component, undefined)
      }
    }
  }

  // The core's changes written now, with the `onChange` callbacks of what it wrote called as
  // they are without a core: once a component's changes are written and before a later
  // component's are. What a callback changes of a later component then goes with this tick,
  // and of an earlier one, or of its own, with the next.
  function holdCoreChanges(core: NativeCore) {
    let written = core.hold!()
    reportWrittenByCore(written)
    while (written.length > 0) {
      written = core.hold!(true)
      reportWrittenByCore(written)
    }
  }

  async function sendMessagesThroughCore(core: NativeCore, entitiesDeletedThisTick: Entity[]) {
    // with one transport, what it sent has nowhere to be passed on to
    getMessages(broadcastMessages)
    const transport = coreTransport!
    const buffer = new ReadWriteByteBuffer()

    // the components the core writes first, as they come first in a bundle (`sendMessages`)
    if (core.hold) holdCoreChanges(core)

    let list = components()
    let reached: Set<ComponentDefinition<unknown>> | undefined
    for (let at = 0; at < list.length; at++) {
      const entry = list[at]
      if (entry.written ?? offered(entry, core)) continue
      const component = entry.component
      const isName = isNetworkName(component)
      const updates = component.getCrdtUpdates()
      for (const message of updates) {
        if (isName) parents.changed(message.entityId)
        if (transport.filter(message as any)) {
          if (message.type === CrdtMessageType.PUT_COMPONENT) {
            PutComponentOperation.write(message.entityId, message.timestamp, message.componentId, message.data, buffer)
          } else if (message.type === CrdtMessageType.DELETE_COMPONENT) {
            DeleteComponent.write(message.entityId, component.componentId, message.timestamp, buffer)
          } else if (message.type === CrdtMessageType.APPEND_VALUE) {
            AppendValueOperation.write(message.entityId, message.timestamp, message.componentId, message.data, buffer)
          }
        }
        if (onProcessEntityComponentChange) {
          const rawValue =
            message.type === CrdtMessageType.PUT_COMPONENT || message.type === CrdtMessageType.APPEND_VALUE
              ? component.get(message.entityId)
              : undefined
          onProcessEntityComponentChange(message.entityId, message.type, component, rawValue)
        }
      }
      if (!quiet(entry, updates) && changed()) {
        list = remaining(list, at, (reached ??= new Set()))
        at = -1
      }
    }

    const { received, written } = core.flush(entitiesDeletedThisTick, buffer.toBinary())
    reportWrittenByCore(written)
    if (onProcessEntityComponentChange) {
      for (const entityId of entitiesDeletedThisTick) {
        onProcessEntityComponentChange(entityId, CrdtMessageType.DELETE_ENTITY)
      }
    }

    const reply = await received
    if (reply.byteLength && transport.onmessage) transport.onmessage(reply)
  }

  /**
   * Iterates the dirty map and generates crdt messages to be send
   */
  async function sendMessages(entitiesDeletedThisTick: Entity[]) {
    if (core && coreSendsAlone()) {
      return sendMessagesThroughCore(core, entitiesDeletedThisTick)
    }
    const shared = entitiesSharedWithPeers()

    // CRDT Messages will be the merge between the recieved transport messages and the new crdt messages
    const crdtMessages = getMessages(broadcastMessages)
    const buffer = new ReadWriteByteBuffer()

    // whether the core writes its own components one by one as they are gone through here
    const holds = shared !== undefined && core?.hold !== undefined
    let list = components()
    let reached: Set<ComponentDefinition<unknown>> | undefined
    let told = core ? tellPending(core, holds) : 0
    for (let at = 0; at < list.length; at++) {
      const entry = list[at]
      // One the core writes that has nothing to tell has no changes to yield and nothing for
      // the core to write.
      if (told !== 0 && entry.told !== told && (entry.written ?? coreWrites(entry))) continue
      const component = entry.component
      const isName = isNetworkName(component)
      const updates = component.getCrdtUpdates(shared)
      let ran = !quiet(entry, updates)
      for (const message of updates) {
        // (an entity this scene shares can be the parent a child of a peer's waits for)
        if (isName) parents.changed(message.entityId)
        const offset = buffer.currentWriteOffset()
        // Avoid creating messages if there is no transport that will handle it
        if (transports.some((t) => t.filter(message))) {
          if (message.type === CrdtMessageType.PUT_COMPONENT) {
            PutComponentOperation.write(message.entityId, message.timestamp, message.componentId, message.data, buffer)
          } else if (message.type === CrdtMessageType.DELETE_COMPONENT) {
            DeleteComponent.write(message.entityId, component.componentId, message.timestamp, buffer)
          } else if (message.type === CrdtMessageType.APPEND_VALUE) {
            AppendValueOperation.write(message.entityId, message.timestamp, message.componentId, message.data, buffer)
          }
          crdtMessages.push({
            ...message,
            messageBuffer: buffer.buffer().subarray(offset, buffer.currentWriteOffset())
          })
        }
        if (onProcessEntityComponentChange) {
          const rawValue =
            message.type === CrdtMessageType.PUT_COMPONENT || message.type === CrdtMessageType.APPEND_VALUE
              ? component.get(message.entityId)
              : undefined

          onProcessEntityComponentChange(message.entityId, message.type, component, rawValue)
        }
      }
      // Every other entity of a component the core writes, written by the core now: once the
      // entities peers are told of are written here, and before the next component is. An
      // `onChange` callback is then called between the same two components as without a core,
      // and what the scene changes while another transport's send is waited for is the next
      // tick's.
      if (holds && (entry.written ?? offered(entry, core!))) {
        reportWrittenByCore(core!.hold!(false, entry.id))
        ran = true
      }
      if (ran) {
        if (changed()) {
          list = remaining(list, at, (reached ??= new Set()))
          at = -1
        }
        if (told !== 0) told = tellPending(core!, false)
      }
    }

    // After all updates, I execute the DeletedEntity messages
    for (const entityId of entitiesDeletedThisTick) {
      const offset = buffer.currentWriteOffset()
      DeleteEntity.write(entityId, buffer)

      crdtMessages.push({
        type: CrdtMessageType.DELETE_ENTITY,
        entityId,
        messageBuffer: buffer.buffer().subarray(offset, buffer.currentWriteOffset())
      })

      onProcessEntityComponentChange && onProcessEntityComponentChange(entityId, CrdtMessageType.DELETE_ENTITY)
    }

    const newParents = updateRenderedParents(crdtMessages)

    // Send CRDT messages to transports
    const transportBuffer = new ReadWriteByteBuffer()
    for (const index in transports) {
      const __NetworkMessagesBuffer: Uint8Array[] = []

      const transportIndex = Number(index)
      const transport = transports[transportIndex]
      const isRendererTransport = transport.type === 'renderer'
      const isNetworkTransport = transport.type === 'network'

      // Reset Buffer for each Transport
      transportBuffer.resetBuffer()
      const buffer = new ReadWriteByteBuffer()

      // Then we send all the new crdtMessages that the transport needs to process
      for (const message of crdtMessages) {
        // Avoid echo messages
        if (message.transportId === transportIndex) continue

        // Redundant message for the transport
        if (!transport.filter(message)) continue

        // Check if adding this message would exceed the size limit
        const currentBufferSize = transportBuffer.currentWriteOffset()
        const messageSize = message.messageBuffer.byteLength

        if (isNetworkTransport && (currentBufferSize + messageSize) / 1024 > LIVEKIT_MAX_SIZE) {
          // If the current buffer has content, save it as a chunk
          if (currentBufferSize > 0) {
            __NetworkMessagesBuffer.push(transportBuffer.toCopiedBinary())
            transportBuffer.resetBuffer()
          }

          // If the message itself is larger than the limit, we need to handle it specially
          // For now, we'll skip it to prevent infinite loops
          if (messageSize / 1024 > LIVEKIT_MAX_SIZE) {
            console.error(`Message too large (${messageSize} bytes), skipping message for entity ${message.entityId}`)
            continue
          }
        }
        const entityId = message.localEntityId ?? message.entityId

        // The renderer has the Transform of a network child with the parent's local entity
        if (isRendererTransport && 'componentId' in message && message.componentId === Transform.componentId) {
          const child = rendered.get(entityId)
          if (child) {
            const timestamp = message.timestamp + child.ahead
            const offset = buffer.currentWriteOffset()
            const isPut =
              message.type === CrdtMessageType.PUT_COMPONENT || message.type === CrdtMessageType.PUT_COMPONENT_NETWORK
            if (isPut) {
              const value = Transform.getOrNull(entityId) ?? undefined
              const data = networkUtils.fixTransformParent(message, value, child.parent)
              PutComponentOperation.write(entityId, timestamp, message.componentId, data, buffer)
            } else {
              DeleteComponent.write(entityId, message.componentId, timestamp, buffer)
            }
            transportBuffer.writeBuffer(buffer.buffer().subarray(offset, buffer.currentWriteOffset()), false)
            continue
          }
        }

        if (isRendererTransport && networkUtils.isNetworkMessage(message)) {
          // If it's the renderer transport and its a NetworkMessage, we need to fix the entityId field and convert it to a known Message.
          // PUT_NETWORK_COMPONENT -> PUT_COMPONENT
          networkUtils.networkMessageToLocal(message, entityId, buffer, transportBuffer)
          // Iterate the next message
          continue
        }

        // If its a network transport and its a PUT_COMPONENT that has a NetworkEntity component, we need to send this message
        // through comms with the EntityID and NetworkID from ther NetworkEntity so everyone can recieve this message and map to their custom entityID.
        if (isNetworkTransport && !networkUtils.isNetworkMessage(message)) {
          const networkData = NetworkEntity.getOrNull(message.entityId)
          // If it has networkData convert the message to PUT_NETWORK_COMPONENT.
          if (networkData) {
            networkUtils.localMessageToNetwork(message, networkData, buffer, transportBuffer)
            // Iterate the next message
            continue
          }
        }
        // Common message
        transportBuffer.writeBuffer(message.messageBuffer, false)
      }

      if (isRendererTransport && newParents.byteLength) transportBuffer.writeBuffer(newParents, false)

      if (isNetworkTransport && transportBuffer.currentWriteOffset()) {
        __NetworkMessagesBuffer.push(transportBuffer.toBinary())
      }
      const message = isNetworkTransport ? __NetworkMessagesBuffer : transportBuffer.toBinary()
      if (shared && core && transport === coreTransport) {
        // what was written here goes after what the core writes for every other entity
        const { received, written } = core.flush([], message as Uint8Array)
        reportWrittenByCore(written)
        const reply = await received
        if (reply.byteLength && transport.onmessage) transport.onmessage(reply)
      } else {
        await transport.send(message)
      }
    }
    forgetRemoved(crdtMessages)
  }

  // What was kept of an entity goes with it, once its last messages are written
  function forgetRemoved(messages: OutgoingMessage[]) {
    for (const message of messages) {
      if (message.type === CrdtMessageType.DELETE_ENTITY || message.type === CrdtMessageType.DELETE_ENTITY_NETWORK) {
        const entity = message.localEntityId ?? message.entityId
        rendered.delete(entity)
        transformTimes.delete(entity)
      }
    }
  }

  /**
   * @public
   * Add a transport to the crdt system
   */
  function addTransport(transport: Transport) {
    const id = transports.push(transport) - 1
    transport.onmessage = parseChunkMessage(id)
    if (!core && transport.core && acceptNativeCore) {
      core = transport.core
      coreTransport = transport
      engine.useNativeCore(core)
      if (core.receiving) {
        receiving = core.receiving
        coreTransportId = id
        receiving.start(NetworkEntity.componentId, syncComponents)
        // what other transports have brought before now comes first
        if (receivedMessages.length) receiving.mark(receivedMessages.length)
      }
    }
  }

  return {
    sendMessages,
    receiveMessages,
    addTransport
  }
}
