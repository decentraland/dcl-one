import type { IEngine, Transport } from '@dcl/ecs'
import { RealmInfo } from '@dcl/ecs'
import type { SendBinaryRequest, SendBinaryResponse } from '~system/CommunicationsController'

import type { ClosingSignal } from './server-closing'
import { createServerClosing } from './server-closing'
import { isStarting } from './startup'
import { createPublisher, createRecovery } from './recovery'
import { createSnapshotIndex } from './snapshot'
import { syncFilter } from './filter'
import { engineToCrdt } from './state'
import { BinaryMessageBus, CommsMessage } from './binary-message-bus'
import { fetchProfile } from './utils'
import { entityUtils } from './entities'
import { createServerValidator } from './server'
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

  void isServerFn({}).then(($: IsServerResponse) => {
    return isServerAtom.swap(!!$.isServer)
  })

  // Entity utils
  const entityDefinitions = entityUtils(engine, myProfile)

  // List of MessageBuss messsages to be sent on every frame to comms
  const pendingMessageBusMessagesToSend: { data: Uint8Array[]; address: string[] }[] = []

  const publisher = createPublisher()
  const binaryMessageBus = BinaryMessageBus((data, address) => {
    pendingMessageBusMessagesToSend.push({
      data: [isServerAtom.getOrNull() ? publisher.tag(data) : data],
      address: address ?? []
    })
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
    if (isStarting(engine)) {
      await broadcast
      return
    }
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
  // Add Sync Transport
  const transport: Transport = {
    filter: syncFilter(engine),
    send: async (messages) => {
      // Let the renderer flush the previous tick's broadcast before running server listeners.
      closing.publishPending()
      // Reserve the first send of the tick for a retry before bulk sync can exhaust the budget.
      const retry = closing.retry()
      if (retry) await exchange([{ data: [retry], address: [] }])
      if (isStarting(engine)) {
        pendingMessageBusMessagesToSend.length = 0
        await exchange([])
        return
      }
      if (tick <= TRANSPORT_INITIALIZED_NUMBER) tick++
      for (const message of tick > TRANSPORT_INITIALIZED_NUMBER ? [messages].flat() : []) {
        if (message.byteLength) {
          DEBUG_NETWORK_MESSAGES() &&
            console.log(...Array.from(serializeCrdtMessages('[NetworkMessage sent]:', message, engine)))

          // Convert regular messages to network messages for broadcasting with chunking
          for (const chunk of serverValidator.convertRegularToNetworkMessage(message)) {
            binaryMessageBus.emit(CommsMessage.CRDT, chunk)
          }
        }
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

  function markReady() {
    requestingState = false
    stateIsSyncronized = true
    isRoomReadyAtom.swap(true)
  }

  const index = createSnapshotIndex(engine)
  function applyDelta(data: Uint8Array, correction: boolean) {
    index.record(data)
    transport.onmessage!(serverValidator.processClientMessages(data, AUTH_SERVER_PEER_ID, correction))
  }
  const recovery = createRecovery(
    () => {
      stateIsSyncronized = requestingState = false
      isRoomReadyAtom.swap(false)
      requestState()
    },
    (chunks, replace) => {
      requestingState = false
      index.replace(chunks)
      for (const chunk of chunks) {
        if (chunk.length)
          transport.onmessage!(serverValidator.processClientMessages(chunk, AUTH_SERVER_PEER_ID, replace))
      }
    },
    applyDelta,
    markReady,
    () => {
      elapsedTimeSinceRequest = 0
    }
  )

  binaryMessageBus.on(CommsMessage.REQ_CRDT_STATE, (data, sender) => {
    if (!isServerAtom.getOrNull()) return
    closing.reply(sender)
    const chunks = engineToCrdt(engine, data.length === 4)
    if (data.length === 4) {
      for (const part of publisher.snapshot(data, chunks))
        binaryMessageBus.emit(CommsMessage.STATE_PART, part, [sender])
    } else {
      for (const chunk of chunks.length ? chunks : [new Uint8Array()]) {
        binaryMessageBus.emit(CommsMessage.RES_CRDT_STATE, chunk, [sender])
      }
    }
  })

  function fromServer(sender: string) {
    return (
      sender === AUTH_SERVER_PEER_ID &&
      !isServerAtom.getOrNull() &&
      RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom
    )
  }
  binaryMessageBus.on(CommsMessage.SERVER_HEARTBEAT, (data, sender) => {
    if (fromServer(sender)) recovery.heartbeat(data)
  })
  binaryMessageBus.on(CommsMessage.STATE_PART, (data, sender) => {
    if (fromServer(sender)) recovery.receivePart(data)
  })
  binaryMessageBus.on(CommsMessage.RES_CRDT_STATE, (data, sender) => {
    if (!fromServer(sender) || !recovery.legacy()) return
    if (data.length) applyDelta(data, false)
    markReady()
  })
  function receiveDelta(value: Uint8Array, correction: boolean) {
    const realm = RealmInfo.getOrNull(engine.RootEntity)
    if (!realm) applyDelta(value, correction)
    else if (realm.isConnectedSceneRoom) recovery.receive(value, correction)
  }
  binaryMessageBus.on(CommsMessage.CRDT, (value, sender) => {
    if (isServerAtom.getOrNull()) transport.onmessage!(serverValidator.processServerMessages(value, sender))
    else if (sender === AUTH_SERVER_PEER_ID) receiveDelta(value, false)
  })
  binaryMessageBus.on(CommsMessage.CRDT_AUTHORITATIVE, (value, sender) => {
    if (sender === AUTH_SERVER_PEER_ID && !isServerAtom.getOrNull()) receiveDelta(value, true)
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
      recovery.reset()
      stateIsSyncronized = requestingState = false
      isRoomReadyAtom.swap(false)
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
      if (isServer && !isStarting(engine) && isRoomReadyAtom.getOrNull() === false) {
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
    if (RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom && !requestingState && !stateIsSyncronized) {
      requestingState = true
      elapsedTimeSinceRequest = 0
      DEBUG_NETWORK_MESSAGES() && console.log('Requesting state...')
      binaryMessageBus.emit(CommsMessage.REQ_CRDT_STATE, recovery.request())
    }
  }

  // System to retry state request if no response is received within the retry interval
  let heartbeat = 0
  engine.addSystem((dt: number) => {
    if (isServerAtom.getOrNull()) {
      if (isStarting(engine)) {
        if (isRoomReadyAtom.getOrNull()) isRoomReadyAtom.swap(false)
        return
      }
      if (!isRoomReadyAtom.getOrNull() && RealmInfo.getOrNull(engine.RootEntity)?.isConnectedSceneRoom) {
        isRoomReadyAtom.swap(true)
      }
      if ((heartbeat += dt) >= 2) {
        heartbeat = 0
        binaryMessageBus.emit(CommsMessage.SERVER_HEARTBEAT, publisher.heartbeat())
      }
      return
    }
    recovery.tick(dt)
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
    onServerReady: recovery.onServerReady,
    onServerDisconnected: recovery.onServerDisconnected,
    onServerClosing: closing.onServerClosing,
    myProfile,
    isStateSyncronized,
    binaryMessageBus,
    eventBus,
    isRoomReadyAtom
  }
}
