import type { SendBinaryRequest, SendBinaryResponse } from '~system/CommunicationsController'

const CLIENT = 'client-a'

type Ecs = typeof import('../../../packages/@dcl/ecs/dist')
type Bus = typeof import('../../../packages/@dcl/sdk/network/binary-message-bus')

describe('when the authoritative server answers a message in its handler', () => {
  // addSyncTransport binds to the global engine, so each case loads fresh modules.
  let ecs: Ecs
  let bus: Bus
  let inbox: Uint8Array[]
  let sent: { to: string[]; data: Uint8Array }[]
  let readEvent: (data: Uint8Array) => { eventType: string | number | symbol; payload: unknown }
  let releaseRendererFrame: () => void
  let rendererEntered: Promise<void>
  let enterRenderer: () => void

  function fromPeer(sender: string, payload: Uint8Array): Uint8Array {
    const name = bus.encodeString(sender)
    const out = new Uint8Array(1 + name.byteLength + 1 + payload.byteLength)
    out.set([name.byteLength], 0)
    out.set(name, 1)
    out.set([bus.CommsMessage.CUSTOM_EVENT], 1 + name.byteLength)
    out.set(payload, 2 + name.byteLength)
    return out
  }

  beforeEach(async () => {
    jest.resetModules()
    ecs = require('../../../packages/@dcl/ecs/dist')
    bus = require('../../../packages/@dcl/sdk/network/binary-message-bus')
    const { addSyncTransport } = require('../../../packages/@dcl/sdk/network/message-bus-sync')
    const { registerMessages } = require('../../../packages/@dcl/sdk/network/events/implementation')
    const { encodeEvent, decodeEvent } = require('../../../packages/@dcl/sdk/network/events/protocol')
    const { engine, Schemas, RealmInfo } = ecs
    inbox = []
    sent = []
    releaseRendererFrame = () => {}
    rendererEntered = new Promise((resolve) => (enterRenderer = resolve))

    // A renderer that answers on its next frame, like the real one.
    engine.addTransport({
      type: 'renderer',
      filter: () => true,
      send: () =>
        new Promise<void>((resolve) => {
          releaseRendererFrame = resolve
          enterRenderer()
        })
    })
    addSyncTransport(
      engine,
      async (request: SendBinaryRequest): Promise<SendBinaryResponse> => {
        for (const peer of request.peerData) for (const data of peer.data) sent.push({ to: peer.address, data })
        const pending = inbox
        inbox = []
        return { data: pending }
      },
      async () => ({ data: { userId: 'server', version: 1, displayName: 'server', hasConnectedWeb3: true } }),
      async () => ({ isServer: true }),
      'network'
    )
    const Messages = { ping: Schemas.Map({ seq: Schemas.Int }), pong: Schemas.Map({ seq: Schemas.Int }) }
    const room = registerMessages(Messages)
    readEvent = (data) => decodeEvent(data, Messages)
    room.onMessage('ping', (data: { seq: number }, context?: { from: string }) => {
      void room.send('pong', { seq: data.seq }, { to: [context!.from] })
    })
    RealmInfo.createOrReplace(engine.RootEntity, {
      baseUrl: 'http://localhost',
      realmName: 'test',
      networkId: 1,
      commsAdapter: 'offline',
      isPreview: true,
      room: 'room',
      isConnectedSceneRoom: true
    })
    for (let i = 0; i < 4; i++) {
      const update = engine.update(0.1)
      await rendererEntered
      rendererEntered = new Promise((resolve) => (enterRenderer = resolve))
      releaseRendererFrame()
      await update
    }
    sent = []
    inbox.push(fromPeer(CLIENT, encodeEvent('ping', { seq: 1 }, Messages)))
    // Reloading the SDK modules takes seconds when the suite runs in parallel
  }, 30000)

  it('should send the reply before the renderer finishes its frame, in the tick that received the message', async () => {
    const update = ecs.engine.update(0.1)
    await rendererEntered
    const events = sent
      .filter(({ data }) => data[0] === bus.CommsMessage.CUSTOM_EVENT)
      .map(({ to, data }) => {
        const { eventType, payload } = readEvent(data.subarray(1))
        return { to, eventType, payload }
      })
    releaseRendererFrame()
    await update

    expect(events).toEqual([{ to: [CLIENT], eventType: 'pong', payload: { seq: 1 } }])
  })
})
