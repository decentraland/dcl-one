import type { Entity, IEngine, Transport } from '@dcl/ecs'
import { CrdtMessageType, EntityState, RealmInfo } from '@dcl/ecs'
import * as components from '@dcl/ecs/dist/components'
import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer'
import { DeleteEntityNetwork } from '@dcl/ecs/dist/serialization/crdt/network/deleteEntityNetwork'
import type { SendBinaryRequest, SendBinaryResponse } from '~system/CommunicationsController'

import type { ClosingSignal } from './server-closing'
import { createServerClosing } from './server-closing'
import { syncFilter } from './filter'
import { engineToCrdt } from './state'
import { BinaryMessageBus, CommsMessage } from './binary-message-bus'
import { fetchProfile } from './utils'
import { entityUtils } from './entities'
import { createServerValidator } from './server'
import { readMessages } from './server/utils'
import type { GetUserDataRequest, GetUserDataResponse } from '~system/UserIdentity'
import { definePlayerHelper } from '../players'
import { serializeCrdtMessages } from '../internal/transports/logger'
import type { IsServerRequest, IsServerResponse } from '~system/EngineApi'
import { Atom } from '../atom'
import { setGlobalRoom, Room } from './events/implementation'

export type IProfile = { networkId: number; userId: string }
// user that we asked for the inital crdt state
export const AUTH_SERVER_PEER_ID = 'authoritative-server'
export const DEBUG_NETWORK_MESSAGES = () => (globalThis as any).DEBUG_NETWORK_MESSAGES ?? false

// Test environment detection without 'as any'
const isTestEnvironment = (): boolean => {
  try {
    if (typeof globalThis === 'undefined') return false
    const globalWithProcess = globalThis as unknown as { process?: { env?: { NODE_ENV?: string } } }
    return globalWithProcess.process?.env?.NODE_ENV === 'test'
  } catch {
    return false
  }
}

/**
 * The engine is to be one built for scenes with an authoritative server, as the SDK's `engine`
 * is (`Engine(undefined, { authoritativePuts: true })`). A plain `Engine()` passes over the
 * server's authoritative puts, so its corrections would never be applied, and maps peers'
 * network messages itself, which this code does outside the engine.
 */
export function addSyncTransport(
  engine: IEngine,
  sendBinary: (msg: SendBinaryRequest) => Promise<SendBinaryResponse & { serverClosing?: ClosingSignal }>,
  getUserData: (value: GetUserDataRequest) => Promise<GetUserDataResponse>,
  isServerFn: (request: IsServerRequest) => Promise<IsServerResponse>,
  name: string
) {
  // Profile Info
  const myProfile: IProfile = {} as IProfile
  fetchProfile(myProfile!, getUserData)

  const isServerAtom = Atom<boolean>()
  const isRoomReadyAtom = Atom<boolean>(false)
  const NetworkEntity = components.NetworkEntity(engine)
  // A client's removals that wait to be asked of the server
  const pendingEntityRemovals = new Set<Entity>()
  // When the server was last asked for each removal, in scene time. A scene may call `removeEntity` on
  // every frame until the entity goes, and is not to send a request on each.
  const removalAskedAt = new Map<Entity, number>()
  const REMOVAL_REQUEST_INTERVAL = 1 // seconds
  let sceneTime = 0
  // The peers' removals that the server has yet to judge
  const pendingServerRemovals: { data: Uint8Array; sender: string }[] = []

  void isServerFn({}).then(($: IsServerResponse) => {
    return isServerAtom.swap(!!$.isServer)
  })

  // Entity utils
  const entityDefinitions = entityUtils(engine, myProfile)

  // List of MessageBuss messsages to be sent on every frame to comms
  const pendingMessageBusMessagesToSend: { data: Uint8Array[]; address: string[] }[] = []

  const binaryMessageBus = BinaryMessageBus((data, address) => {
    pendingMessageBusMessagesToSend.push({ data: [data], address: address ?? [] })
  })

  function getMessagesToSend(): typeof pendingMessageBusMessagesToSend {
    const messages = [...pendingMessageBusMessagesToSend]
    pendingMessageBusMessagesToSend.length = 0
    return messages
  }

  const closing = createServerClosing(binaryMessageBus)
  binaryMessageBus.on(CommsMessage.SERVER_CLOSING, (bytes, sender) => {
    if (sender !== AUTH_SERVER_PEER_ID || isServerAtom.getOrNull()) return
    if (RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom) closing.receive(bytes)
  })

  async function exchange(peerData = getMessagesToSend()) {
    const response = await sendBinary({ data: [], peerData })
    // Hand the notice directly to the runtime before any scene callbacks can block this tick.
    const broadcast =
      response.serverClosing && (await isServerAtom.deref())
        ? closing.broadcast(response.serverClosing, (data) =>
            sendBinary({ data: [], peerData: [{ data: [data], address: [] }] })
          )
        : undefined
    binaryMessageBus.__processMessages(response.data)
    if (broadcast) binaryMessageBus.__processMessages((await broadcast).data)
  }

  const players = definePlayerHelper(engine)

  let stateIsSyncronized = false

  /**
   * We need to wait till 2 ticks that is when the engine is ready to send new messages.
   * The first tick is for the client engine processing the CRDT messages,
   * and the second one are the messages created by the main() function.
   * So to avoid sending those messages, that all the clients have, through the network we put this validation here.
   */
  let tick = 0
  const TRANSPORT_INITIALIZED_NUMBER = isTestEnvironment() ? 0 : 2

  // A client in sync asks the server before it removes a synced entity: a removal that the server
  // refuses can't be undone. With no server to ask yet, the entity is removed at once.
  engine.addEntityRemovalHandler((entity) => {
    if (
      isServerAtom.getOrNull() ||
      !stateIsSyncronized ||
      engine.getEntityState(entity) !== EntityState.UsedEntity ||
      !NetworkEntity.has(entity)
    ) {
      return false
    }
    pendingEntityRemovals.add(entity)
    return true
  })

  // Add Sync Transport
  const transport: Transport = {
    filter: syncFilter(engine),
    send: async (messages) => {
      // Let the renderer flush the previous tick's broadcast before running server listeners.
      closing.publishPending()
      // Reserve the first send of the tick for a retry before bulk sync can exhaust the budget.
      const retry = closing.retry()
      if (retry) await exchange([{ data: [retry], address: [] }])
      if (tick <= TRANSPORT_INITIALIZED_NUMBER) tick++
      if (tick > TRANSPORT_INITIALIZED_NUMBER) {
        for (const message of DEBUG_NETWORK_MESSAGES() ? [messages].flat() : []) {
          console.log(...Array.from(serializeCrdtMessages('[NetworkMessage sent]:', message, engine)))
        }
        // Convert regular messages to network messages for broadcasting with chunking
        for (const chunk of serverValidator.convertRegularToNetworkMessage(messages, !!isServerAtom.getOrNull())) {
          binaryMessageBus.emit(CommsMessage.CRDT, chunk)
        }
      }
      for (const entity of removalAskedAt.keys()) {
        if (engine.getEntityState(entity) !== EntityState.UsedEntity) removalAskedAt.delete(entity)
      }
      for (const entity of pendingEntityRemovals) {
        const network = NetworkEntity.getOrNull(entity)
        // The server may have removed it since
        if (!network || engine.getEntityState(entity) !== EntityState.UsedEntity) {
          pendingEntityRemovals.delete(entity)
          continue
        }
        const askedAt = removalAskedAt.get(entity)
        if (askedAt !== undefined && sceneTime - askedAt < REMOVAL_REQUEST_INTERVAL) continue
        removalAskedAt.set(entity, sceneTime)
        pendingEntityRemovals.delete(entity)
        const buffer = new ReadWriteByteBuffer()
        DeleteEntityNetwork.write(network.entityId, network.networkId, buffer)
        binaryMessageBus.emit(CommsMessage.CRDT, buffer.toBinary(), [AUTH_SERVER_PEER_ID])
      }
      for (const { data, sender } of pendingServerRemovals.splice(0)) {
        transport.onmessage!(serverValidator.processServerMessages(data, sender))
      }
      await exchange()
      // Flush handler replies this tick.
      if (pendingMessageBusMessagesToSend.length) await exchange()
    },
    type: name
  }

  // Server validation setup
  const serverValidator = createServerValidator({
    engine,
    binaryMessageBus
  })

  // Initialize Event Bus with registered schemas
  const eventBus = new Room(engine, binaryMessageBus, isServerAtom, isRoomReadyAtom)

  // Set global eventBus instance
  setGlobalRoom(eventBus)

  engine.addTransport(transport)
  // End add sync transport

  // Receive & Process CRDT_STATE
  binaryMessageBus.on(CommsMessage.REQ_CRDT_STATE, async (data, sender) => {
    // Requests arriving before role resolution are recovered by the requester's retry.
    if (!isServerAtom.getOrNull()) return

    DEBUG_NETWORK_MESSAGES() && console.log('[REQ_CRDT_STATE]', sender, Date.now())
    closing.reply(sender)
    const chunks = engineToCrdt(engine)
    if (chunks.length === 0) {
      DEBUG_NETWORK_MESSAGES() && console.log('[Emiting empty state:]', sender, Date.now())
      binaryMessageBus.emit(CommsMessage.RES_CRDT_STATE, new Uint8Array(), [sender])
    } else {
      for (const chunk of chunks) {
        DEBUG_NETWORK_MESSAGES() && console.log('[Emiting:]', sender, Date.now())
        binaryMessageBus.emit(CommsMessage.RES_CRDT_STATE, chunk, [sender])
      }
    }
  })
  binaryMessageBus.on(CommsMessage.RES_CRDT_STATE, async (data, sender) => {
    if (isServerAtom.getOrNull() || sender !== AUTH_SERVER_PEER_ID) return

    requestingState = false
    elapsedTimeSinceRequest = 0
    DEBUG_NETWORK_MESSAGES() && console.log('[Processing CRDT State]', data.byteLength / 1024, 'KB')
    if (data.byteLength > 0) {
      transport.onmessage!(serverValidator.processClientMessages(data, sender))
    }
    stateIsSyncronized = true

    // IMPORTANT: Only mark room as ready AFTER state is synchronized
    // This ensures comms is truly connected and working
    const realmInfo = RealmInfo.getOrNull(engine.RootEntity)
    if (realmInfo) {
      DEBUG_NETWORK_MESSAGES() && console.log('[isRoomReady] Marking room as ready after state sync')
      isRoomReadyAtom.swap(true)
    }
  })

  // received message from the network
  binaryMessageBus.on(CommsMessage.CRDT, (value, sender) => {
    const isServer = isServerAtom.getOrNull()
    DEBUG_NETWORK_MESSAGES() &&
      console.log(
        transport.type,
        ...Array.from(serializeCrdtMessages('[NetworkMessage received]:', value, engine)),
        isServer
      )
    if (isServer) {
      const updates = new ReadWriteByteBuffer()
      const removals = new ReadWriteByteBuffer()
      for (const message of readMessages(value)) {
        if (message.type === CrdtMessageType.DELETE_ENTITY_NETWORK) {
          // Judged once the engine has applied the updates that came with it
          removals.writeBuffer(message.messageBuffer, false)
        } else {
          updates.writeBuffer(message.messageBuffer, false)
        }
      }
      if (removals.currentWriteOffset()) pendingServerRemovals.push({ data: removals.toBinary(), sender })
      transport.onmessage!(serverValidator.processServerMessages(updates.toBinary(), sender))
    } else if (sender === AUTH_SERVER_PEER_ID) {
      // Process network messages from server and convert to regular messages
      transport.onmessage!(serverValidator.processClientMessages(value, sender))
    }
  })

  // received authoritative message from server - force apply to fix invalid local state
  binaryMessageBus.on(CommsMessage.CRDT_AUTHORITATIVE, (value, sender) => {
    // Only accept authoritative messages from authoritative server
    if (sender !== AUTH_SERVER_PEER_ID) return

    // DEBUG_NETWORK_MESSAGES() &&
    console.log('[AUTHORITATIVE] Received authoritative message from server:', value.byteLength, 'bytes')

    // Process authoritative messages by forcing them through normal CRDT processing
    // but with a timestamp that's guaranteed to be accepted
    const authoritativeBuffer = serverValidator.processClientMessages(value, sender, true)
    if (authoritativeBuffer.byteLength > 0) {
      // Apply authoritative message through normal transport, but the server's messages
      // should be processed as authoritative with special timestamp handling
      transport.onmessage!(authoritativeBuffer)

      DEBUG_NETWORK_MESSAGES() && console.log('[AUTHORITATIVE] Applied server authoritative message to local state')
    }
  })

  players.onEnterScene((player) => {
    DEBUG_NETWORK_MESSAGES() && console.log('[onEnterScene]', player.userId)
    if (!isServerAtom.getOrNull() && myProfile.userId === player.userId) {
      requestState()
    }
  })

  // Asks for the REQ_CRDT_STATE when its connected to comms
  let previousRealm = RealmInfo.getOrNull(engine.RootEntity)
  RealmInfo.onChange(engine.RootEntity, (value) => {
    const isServer = isServerAtom.getOrNull()
    if (
      !isServer &&
      (!value?.isConnectedSceneRoom ||
        value.room !== previousRealm?.room ||
        value.baseUrl !== previousRealm?.baseUrl ||
        value.realmName !== previousRealm?.realmName)
    ) {
      closing.reset()
    }
    previousRealm = value ?? null

    if (!value?.isConnectedSceneRoom) {
      // Only react when actually transitioning from ready to not ready
      if (isRoomReadyAtom.getOrNull() === true) {
        DEBUG_NETWORK_MESSAGES() && console.log('Disconnected from comms')
        isRoomReadyAtom.swap(false)
        if (!isServer) {
          stateIsSyncronized = false
        }
      }
    }

    if (value?.isConnectedSceneRoom) {
      requestState()

      // For servers, mark as ready immediately when connected
      // (servers don't need to sync state from anyone)
      if (isServer && isRoomReadyAtom.getOrNull() === false) {
        DEBUG_NETWORK_MESSAGES() && console.log('[isRoomReady] Server marking room as ready')
        isRoomReadyAtom.swap(true)
      }
      // For clients, room will be marked ready after receiving CRDT state (above)
    }
  })

  let requestingState = false
  let elapsedTimeSinceRequest = 0
  const STATE_REQUEST_RETRY_INTERVAL = 2.0 // seconds

  /**
   * Why we have to request the state if we have a server that can send us the state when we joined?
   * The thing is that when the server detects a new JOIN_PARTICIPANT on livekit room, it sends automatically the state to that peer.
   * But in unity, it takes more time, so that message is not being delivered to the client.
   * So instead, when we are finally connected to the room, we request the state, and then the server answers with the state :)
   *
   * If no response is received within 2 seconds, the request is automatically retried.
   */
  function requestState() {
    if (isServerAtom.getOrNull()) return
    if (RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom && !requestingState) {
      requestingState = true
      elapsedTimeSinceRequest = 0
      DEBUG_NETWORK_MESSAGES() && console.log('Requesting state...')
      binaryMessageBus.emit(CommsMessage.REQ_CRDT_STATE, new Uint8Array())
    }
  }

  // System to retry state request if no response is received within the retry interval
  engine.addSystem((dt: number) => {
    sceneTime += dt
    if (requestingState && !stateIsSyncronized) {
      elapsedTimeSinceRequest += dt
      if (elapsedTimeSinceRequest >= STATE_REQUEST_RETRY_INTERVAL) {
        DEBUG_NETWORK_MESSAGES() && console.log('State request timed out, retrying...')
        elapsedTimeSinceRequest = 0
        requestingState = false
        requestState()
      }
    }
  })

  players.onLeaveScene((userId) => {
    DEBUG_NETWORK_MESSAGES() && console.log('[onLeaveScene]', userId)
  })

  function isStateSyncronized() {
    return stateIsSyncronized
  }

  return {
    ...entityDefinitions,
    onServerClosing: closing.onServerClosing,
    myProfile,
    isStateSyncronized,
    binaryMessageBus,
    eventBus,
    isRoomReadyAtom
  }
}
