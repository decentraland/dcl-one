import type { SendBinaryRequest } from '~system/CommunicationsController'
import type { ServerClosing } from '../../../packages/@dcl/sdk/network/server-closing'

const deadlineMs = 2000000000000
const notice: ServerClosing = { reason: 'redeploy', deadlineMs }
const authority = 'authoritative-server'

function payload(reason = 2, deadline = deadlineMs, remaining = deadline - Date.now()) {
  const bytes = new Uint8Array(13)
  bytes[0] = reason
  new DataView(bytes.buffer).setFloat64(1, deadline, true)
  new DataView(bytes.buffer).setUint32(9, remaining, true)
  return bytes
}

async function boot(isServer: boolean | Promise<boolean>) {
  jest.resetModules()
  const {
    engine,
    RealmInfo
  }: typeof import('../../../packages/@dcl/ecs/dist') = require('../../../packages/@dcl/ecs/dist')
  const {
    CommsMessage,
    encodeString
  }: typeof import('../../../packages/@dcl/sdk/network/binary-message-bus') = require('../../../packages/@dcl/sdk/network/binary-message-bus')
  const {
    addSyncTransport
  }: typeof import('../../../packages/@dcl/sdk/network/message-bus-sync') = require('../../../packages/@dcl/sdk/network/message-bus-sync')
  const inbox: Uint8Array[] = []
  const signals: ({ reason: string; deadlineMs: number } | undefined)[] = []
  const sent: { address: string[]; data: Uint8Array }[] = []
  const outgoing: number[][] = []
  const { onServerClosing, isStateSyncronized, binaryMessageBus } = addSyncTransport(
    engine,
    async (request: SendBinaryRequest) => {
      outgoing.push(request.peerData.flatMap((peer) => peer.data.map((packet) => packet[0])))
      for (const peer of request.peerData) {
        for (const data of peer.data) {
          if (data[0] === CommsMessage.SERVER_CLOSING) sent.push({ address: peer.address, data })
        }
      }
      return { data: inbox.splice(0), serverClosing: signals.shift() }
    },
    async () => ({
      data: {
        userId: 'me',
        version: 1,
        displayName: 'me',
        hasConnectedWeb3: true,
        avatar: undefined,
        hasClaimedName: false
      }
    }),
    async () => ({ isServer: await isServer }),
    'network'
  )
  function receive(sender: string, data = payload(), type = CommsMessage.SERVER_CLOSING) {
    deliver(sender, new Uint8Array([type, ...data]))
  }
  function deliver(sender: string, packet: Uint8Array) {
    const name = encodeString(sender)
    inbox.push(new Uint8Array([name.length, ...name, ...packet]))
  }
  function connect(isConnectedSceneRoom: boolean, room = 'room') {
    RealmInfo.createOrReplace(engine.RootEntity, {
      baseUrl: 'http://localhost',
      realmName: 'test',
      networkId: 1,
      commsAdapter: 'offline',
      isPreview: true,
      room,
      isConnectedSceneRoom
    })
  }
  const tick = () => engine.update(0.1)
  connect(true)
  for (let i = 0; i < 3; i++) await tick()
  return {
    onServerClosing,
    isStateSyncronized,
    outgoing,
    queueEvent: () => binaryMessageBus.emit(CommsMessage.CUSTOM_EVENT, new Uint8Array([1])),
    tick,
    connect,
    sent,
    signals,
    receive,
    deliver,
    request: () => receive('late', new Uint8Array(), CommsMessage.REQ_CRDT_STATE)
  }
}

describe('server closing', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs - 1000)
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([-120000, 120000])('uses the remaining time with %i ms of client clock skew', async (skew) => {
    const server = await boot(true)
    const client = await boot(false)
    const listener = jest.fn()
    client.onServerClosing(listener)
    server.signals.push(notice)
    await server.tick()
    const packet = server.sent[0].data
    const localDeadline = deadlineMs + skew
    const clock = jest.spyOn(Date, 'now').mockReturnValue(localDeadline - 1000)
    client.deliver(authority, packet)
    await client.tick()
    expect(listener.mock.calls).toEqual([[{ ...notice, deadlineMs: localDeadline }]])
    for (const time of [localDeadline - 100, localDeadline, localDeadline + 1]) {
      clock.mockReturnValue(time)
      client.deliver(authority, packet)
      await client.tick()
    }
    const late = jest.fn()
    client.onServerClosing(late)
    expect(late).not.toHaveBeenCalled()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('receives the closing copy alongside state before role resolution', async () => {
    let resolveRole!: (server: boolean) => void
    const client = await boot(
      new Promise<boolean>((resolve) => {
        resolveRole = resolve
      })
    )
    const listener = jest.fn()
    client.onServerClosing(listener)
    client.receive(authority)
    client.deliver(authority, new Uint8Array([9]))
    await client.tick()
    expect(client.isStateSyncronized()).toBe(true)
    expect(listener.mock.calls).toEqual([[notice]])
    resolveRole(false)
    await client.tick()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('accepts a legacy deadline on synchronized clocks', async () => {
    const client = await boot(false)
    const listener = jest.fn()
    client.onServerClosing(listener)
    client.receive(authority, payload().slice(0, 9))
    await client.tick()
    expect(listener.mock.calls).toEqual([[notice]])
  })

  it('replaces the retry schedule and processes a state request on a retry tick', async () => {
    const server = await boot(true)
    const start = deadlineMs - 10000
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
    const listener = jest.fn()
    server.onServerClosing(listener)
    server.signals.push(notice)
    await server.tick()
    const replacement = { reason: 'shutdown', deadlineMs: deadlineMs + 1000 }
    clock.mockReturnValue(start + 500)
    server.signals.push(replacement)
    await server.tick()
    clock.mockReturnValue(start + 1000)
    await server.tick()
    expect(server.sent).toHaveLength(2)
    expect(listener.mock.calls).toEqual([[notice], [replacement]])
    clock.mockReturnValue(start + 1500)
    server.outgoing.length = 0
    server.queueEvent()
    server.request()
    await server.tick()
    expect(server.outgoing[0]).toEqual([10])
    expect(server.outgoing[1]).toContain(6)
    const data = new Uint8Array([10, ...payload(1, replacement.deadlineMs)])
    expect(server.sent.slice(2)).toEqual([
      { address: [], data },
      { address: ['late'], data }
    ])
  })

  it('accepts a slower replacement server after expiry without reviving the previous countdown', async () => {
    const client = await boot(false)
    const listener = jest.fn()
    client.onServerClosing(listener)
    const original = payload()
    client.receive(authority, original)
    await client.tick()

    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs)
    client.receive(authority, original)
    client.receive(authority, payload(2, deadlineMs - 120000, 5000))
    await client.tick()
    expect(listener.mock.calls).toEqual([[notice], [{ ...notice, deadlineMs: deadlineMs + 5000 }]])
  })

  it('ignores a delayed packet from before a replacement notice', async () => {
    const client = await boot(false)
    const listener = jest.fn()
    client.onServerClosing(listener)
    const original = payload()
    client.receive(authority, original)
    await client.tick()
    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs - 500)
    client.receive(authority, payload(1))
    client.receive(authority, original)
    await client.tick()
    expect(listener.mock.calls).toEqual([[notice], [{ reason: 'shutdown', deadlineMs }]])
  })

  it('rejects a later retry of a superseded notice even after the new countdown expires', async () => {
    const client = await boot(false)
    const listener = jest.fn()
    client.onServerClosing(listener)
    client.receive(authority, payload())
    await client.tick()
    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs)
    client.receive(authority, payload(1, deadlineMs - 120000, 5000))
    await client.tick()
    client.receive(authority, payload(2, deadlineMs, 100))
    await client.tick()
    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs + 6000)
    client.receive(authority, payload(2, deadlineMs, 100))
    await client.tick()
    expect(listener.mock.calls).toEqual([[notice], [{ reason: 'shutdown', deadlineMs: deadlineMs + 5000 }]])
  })

  it('honors unsubscription between broadcast and server publication', async () => {
    const server = await boot(true)
    const listener = jest.fn()
    const unsubscribe = server.onServerClosing(listener)
    server.signals.push(notice)
    await server.tick()
    unsubscribe()
    await server.tick()
    expect(listener).not.toHaveBeenCalled()
  })

  it('delivers the server broadcast to two clients once each, even after a state replay', async () => {
    const server = await boot(true)
    const first = await boot(false)
    const second = await boot(false)
    const listeners = [server, first, second].map((transport) => {
      const listener = jest.fn()
      transport.onServerClosing(listener)
      return listener
    })

    server.signals.push(notice)
    await server.tick()
    expect(server.sent).toHaveLength(1)
    const broadcast = server.sent[0]
    expect(broadcast.address).toEqual([])
    for (const client of [first, second]) {
      client.deliver(authority, broadcast.data)
      await client.tick()
    }
    expect(listeners[0]).not.toHaveBeenCalled()
    await server.tick()
    for (const listener of listeners) expect(listener.mock.calls).toEqual([[notice]])

    server.request()
    await server.tick()
    const replay = server.sent[1]
    expect(replay.address).toEqual(['late'])
    second.deliver(authority, replay.data)
    await second.tick()
    expect(listeners[2].mock.calls).toEqual([[notice]])
  })

  it('recovers a dropped broadcast with at most two retries and no duplicate callbacks', async () => {
    const server = await boot(true)
    const client = await boot(false)
    const local = jest.fn()
    const remote = jest.fn()
    server.onServerClosing(local)
    client.onServerClosing(remote)
    const start = deadlineMs - 10000
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
    server.signals.push(notice)
    await server.tick()
    // Drop the first packet and deliver only retries to the client.
    for (const [elapsed, expected] of [
      [999, 1],
      [1000, 2],
      [1001, 2],
      [4999, 2],
      [5000, 3],
      [9000, 3]
    ]) {
      clock.mockReturnValue(start + elapsed)
      server.signals.push(notice)
      const before = server.sent.length
      await server.tick()
      expect(server.sent).toHaveLength(expected)
      for (const packet of server.sent.slice(before)) {
        expect(packet).toEqual({ address: [], data: new Uint8Array([10, ...payload()]) })
        client.deliver(authority, packet.data)
      }
      await client.tick()
    }
    expect(local.mock.calls).toEqual([[notice]])
    expect(remote.mock.calls).toEqual([[notice]])
  })

  it('coalesces both retries when a tick misses both send times', async () => {
    const server = await boot(true)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadlineMs - 10000)
    server.signals.push(notice)
    await server.tick()
    clock.mockReturnValue(deadlineMs - 100)
    await server.tick()
    await server.tick()
    expect(server.sent).toHaveLength(2)
  })

  it('broadcasts once on the server, replays to late peers and stops at the deadline', async () => {
    const { onServerClosing, tick, signals, receive, sent, request } = await boot(true)
    const listener = jest.fn()
    onServerClosing(listener)
    receive(authority, payload(1))
    signals.push(notice, notice)
    await tick()
    await tick()
    expect(listener.mock.calls).toEqual([[notice]])
    const data = new Uint8Array([10, ...payload()])
    expect(sent).toEqual([{ address: [], data }])
    request()
    await tick()
    expect(sent[1]).toEqual({ address: ['late'], data })
    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs)
    request()
    await tick()
    expect(sent).toHaveLength(2)
    const late = jest.fn()
    onServerClosing(late)
    expect(late).not.toHaveBeenCalled()
  })

  it('replies immediately but defers all server listeners one tick without waiting for their promises', async () => {
    const { onServerClosing, tick, signals, sent, request } = await boot(true)
    const neverSettles = jest.fn(() => new Promise<void>(() => {}))
    onServerClosing(neverSettles)
    request()
    signals.push(notice, notice)
    await tick()
    expect(sent.map((packet) => packet.address)).toEqual([[], ['late']])
    expect(neverSettles).not.toHaveBeenCalled()
    const betweenTicks = jest.fn()
    onServerClosing(betweenTicks)
    expect(betweenTicks).not.toHaveBeenCalled()
    await tick()
    expect(neverSettles.mock.calls).toEqual([[notice]])
    expect(betweenTicks.mock.calls).toEqual([[notice]])
    const late = jest.fn()
    onServerClosing(late)
    expect(late.mock.calls).toEqual([[notice]])
    await tick()
    expect(neverSettles).toHaveBeenCalledTimes(1)
    expect(betweenTicks).toHaveBeenCalledTimes(1)
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('skips server publication if the deadline passes before the next tick', async () => {
    const { onServerClosing, tick, signals } = await boot(true)
    const listener = jest.fn()
    onServerClosing(listener)
    signals.push(notice)
    await tick()
    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs)
    await tick()
    expect(listener).not.toHaveBeenCalled()
  })

  it('hands off the broadcast before callbacks and isolates synchronous and async failures', async () => {
    const { onServerClosing, tick, signals, sent } = await boot(true)
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    const sentAtCallback: number[] = []
    onServerClosing(() => {
      sentAtCallback.push(sent.length)
      throw new Error('sync')
    })
    onServerClosing(async () => {
      throw new Error('async')
    })
    const listener = jest.fn()
    onServerClosing(listener)
    signals.push({ reason: 'unknown', deadlineMs })
    await tick()
    expect(sent).toEqual([])
    expect(listener).not.toHaveBeenCalled()
    signals.push(notice)
    await tick()
    expect(sentAtCallback).toEqual([])
    await tick()
    expect(sentAtCallback).toEqual([1])
    expect(listener.mock.calls).toEqual([[notice]])
    expect(error).toHaveBeenCalledTimes(2)
  })

  it('clears the notice when the room changes without a disconnect', async () => {
    const { onServerClosing, tick, connect, receive } = await boot(false)
    receive(authority)
    await tick()
    const listener = jest.fn()
    onServerClosing(listener)
    expect(listener).toHaveBeenCalledTimes(1)
    connect(true, 'replacement')
    await tick()
    const late = jest.fn()
    onServerClosing(late)
    expect(late).not.toHaveBeenCalled()
  })

  it('flushes a signal first received while replying in the same tick', async () => {
    const { tick, signals, sent, request } = await boot(true)
    request()
    signals.push(undefined, { reason: 'shutdown', deadlineMs })
    await tick()
    expect(sent).toEqual([{ address: [], data: new Uint8Array([10, ...payload(1)]) }])
  })

  it('ignores local client signals, other peers and invalid or expired notices', async () => {
    const { onServerClosing, tick, signals, receive, sent } = await boot(false)
    const listener = jest.fn()
    onServerClosing(listener)
    signals.push(notice)
    receive('peer')
    for (const data of [
      new Uint8Array(8),
      new Uint8Array(10),
      payload(3),
      payload(1, deadlineMs, 60001),
      payload(1, deadlineMs, 0),
      payload(1, -1, 100),
      payload(1, NaN),
      payload(1, Infinity),
      payload(1, deadlineMs - 1000),
      payload(1, deadlineMs + 0.5)
    ])
      receive(authority, data)
    await tick()
    expect(listener).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('deduplicates client notices, replays to late listeners and clears state on disconnect', async () => {
    const { onServerClosing, tick, connect, receive, sent } = await boot(false)
    const listener = jest.fn()
    const unsubscribe = onServerClosing(listener)
    receive(authority)
    receive(authority)
    await tick()
    const late = jest.fn()
    onServerClosing(late)
    expect(late.mock.calls).toEqual([[notice]])
    unsubscribe()
    connect(false)
    await tick()
    const next = jest.fn()
    onServerClosing(next)
    expect(next).not.toHaveBeenCalled()
    connect(true)
    receive(authority)
    await tick()
    expect(next.mock.calls).toEqual([[notice]])
    expect(listener.mock.calls).toEqual([[notice]])
    expect(sent).toEqual([])
  })
})
