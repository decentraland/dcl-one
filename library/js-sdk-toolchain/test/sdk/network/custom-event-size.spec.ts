import { Engine, Schemas } from '../../../packages/@dcl/ecs/src'
import {
  BinaryMessageBus,
  CommsMessage,
  encodeString,
  MAX_BINARY_SENDS_PER_TICK,
  MAX_COMMS_MESSAGE_BYTES,
  takeSendBatch
} from '../../../packages/@dcl/sdk/src/network/binary-message-bus'
import type { PeerMessages } from '../../../packages/@dcl/sdk/src/network/binary-message-bus'
import { Room, registerMessages, setGlobalRoom } from '../../../packages/@dcl/sdk/src/network/events/implementation'
import { encodeEvent } from '../../../packages/@dcl/sdk/src/network/events/protocol'
import {
  createEventReassembler,
  FRAGMENT_DATA_BYTES,
  MAX_CUSTOM_EVENT_BYTES,
  MAX_WHOLE_EVENT_BYTES,
  splitEvent
} from '../../../packages/@dcl/sdk/src/network/events/fragments'
import { addSyncTransport, AUTH_SERVER_PEER_ID } from '../../../packages/@dcl/sdk/src/network/message-bus-sync'
import { Engine as DistEngine } from '../../../packages/@dcl/ecs/dist'
import * as components from '../../../packages/@dcl/ecs/dist/components'
import type { SendBinaryRequest } from '~system/CommunicationsController'
import { Atom } from '../../../packages/@dcl/sdk/src/atom'

const CLIENT = '0x0000000000000000000000000000000000000001'
const Messages = { blob: Schemas.String }

type Sent = { message: Uint8Array; to?: string[] }

// What the engine hands the receiver: [sender length][sender][message]
function delivered(sender: string, message: Uint8Array): Uint8Array {
  const encoded = encodeString(sender)
  const out = new Uint8Array(1 + encoded.byteLength + message.byteLength)
  out.set([encoded.byteLength], 0)
  out.set(encoded, 1)
  out.set(message, 1 + encoded.byteLength)
  return out
}

function createRoom(isServer: boolean, sent: Sent[], ready: Atom<boolean> = Atom<boolean>(true)) {
  const bus = BinaryMessageBus<CommsMessage>((message, to) => {
    sent.push({ message, to })
  })
  const room = new Room<typeof Messages>(Engine(), bus, Atom<boolean>(isServer), ready)
  return { bus, room }
}

// The event payload length that makes the encoded 'blob' event exactly `size` bytes.
function payloadLengthFor(size: number): number {
  return size - encodeEvent('blob', '', Messages).byteLength
}

// Seeded Fisher-Yates, so the order is the same on every run.
function shuffle<T>(items: T[], seed: number): void {
  let state = seed
  const next = () => {
    state = (state * 1103515245 + 12345) % 0x80000000
    return state / 0x80000000
  }
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[items[i], items[j]] = [items[j], items[i]]
  }
}

describe('when a custom event is sent', () => {
  let clientSent: Sent[]
  let serverSent: Sent[]
  let client: ReturnType<typeof createRoom>
  let server: ReturnType<typeof createRoom>
  let received: { data: string; from?: string }[]

  beforeEach(() => {
    clientSent = []
    serverSent = []
    received = []
    client = createRoom(false, clientSent)
    server = createRoom(true, serverSent)
    setGlobalRoom(server.room as unknown as Room)
    registerMessages(Messages)
    server.room.onMessage('blob', (data, context) => {
      received.push({ data, from: context?.from })
    })
  })

  afterEach(() => {
    server.room.clear()
    client.room.clear()
  })

  async function deliverToServer() {
    server.bus.__processMessages(clientSent.map(({ message }) => delivered(CLIENT, message)))
    await new Promise((resolve) => setImmediate(resolve))
  }

  describe('and its encoded size is exactly the largest that fits one message', () => {
    let data: string

    beforeEach(async () => {
      data = 'a'.repeat(payloadLengthFor(MAX_WHOLE_EVENT_BYTES))
      await client.room.send('blob', data)
    })

    it('should send it as a single CUSTOM_EVENT message at the engine limit', () => {
      expect(clientSent.map(({ message }) => [message[0], message.byteLength])).toEqual([
        [CommsMessage.CUSTOM_EVENT, MAX_COMMS_MESSAGE_BYTES]
      ])
    })

    it('should deliver it to the server handler', async () => {
      await deliverToServer()
      expect(received).toEqual([{ data, from: CLIENT }])
    })
  })

  describe('and its encoded size is one byte over what fits one message', () => {
    let data: string

    beforeEach(async () => {
      data = 'b'.repeat(payloadLengthFor(MAX_WHOLE_EVENT_BYTES + 1))
      await client.room.send('blob', data)
    })

    it('should send it as fragments that each fit the engine limit', () => {
      expect(clientSent.map(({ message }) => [message[0], message.byteLength <= MAX_COMMS_MESSAGE_BYTES])).toEqual([
        [CommsMessage.CUSTOM_EVENT_FRAGMENT, true],
        [CommsMessage.CUSTOM_EVENT_FRAGMENT, true]
      ])
    })

    it('should deliver the whole event to the server handler', async () => {
      await deliverToServer()
      expect(received).toEqual([{ data, from: CLIENT }])
    })
  })

  describe('and it is 16 KiB', () => {
    let data: string

    beforeEach(async () => {
      data = Array.from({ length: 16 * 1024 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('')
      await client.room.send('blob', data)
    })

    describe('and its fragments arrive in reverse order', () => {
      beforeEach(async () => {
        clientSent.reverse()
        await deliverToServer()
      })

      it('should deliver the whole event to the server handler once', () => {
        expect(received).toEqual([{ data, from: CLIENT }])
      })
    })
  })

  describe('and a client has several large events in flight whose fragments arrive shuffled', () => {
    let sentData: string[]

    beforeEach(async () => {
      sentData = Array.from({ length: 6 }, (_, n) => String.fromCharCode(103 + n).repeat(100 * 1024))
      for (const data of sentData) await client.room.send('blob', data)
      shuffle(clientSent, 7)
      await deliverToServer()
    })

    it('should deliver every event to the server handler', () => {
      expect(received.map(({ data }) => data).sort()).toEqual(sentData)
    })
  })

  describe('and the server sends a large event to specific peers', () => {
    let clientReceived: string[]

    beforeEach(async () => {
      clientReceived = []
      client.room.onMessage('blob', (data) => {
        clientReceived.push(data)
      })
      await server.room.send('blob', 'c'.repeat(20 * 1024), { to: [CLIENT] })
      client.bus.__processMessages(serverSent.map(({ message }) => delivered(AUTH_SERVER_PEER_ID, message)))
      await new Promise((resolve) => setImmediate(resolve))
    })

    it('should address every fragment to those peers', () => {
      expect(serverSent.every(({ to }) => to?.length === 1 && to[0] === CLIENT)).toBe(true)
    })

    it('should deliver the whole event to the client handler', () => {
      expect(clientReceived).toEqual(['c'.repeat(20 * 1024)])
    })
  })

  describe('and the room is not ready yet', () => {
    let ready: Atom<boolean>
    let data: string

    beforeEach(async () => {
      ready = Atom<boolean>(false)
      clientSent = []
      client = createRoom(false, clientSent, ready)
      data = 'e'.repeat(16 * 1024)
      await client.room.send('blob', data)
    })

    describe('and it becomes ready', () => {
      beforeEach(async () => {
        ready.swap(true)
        await new Promise((resolve) => setImmediate(resolve))
        await deliverToServer()
      })

      it('should send the queued event in fragments that rebuild it whole', () => {
        expect(received).toEqual([{ data, from: CLIENT }])
      })
    })

    it('should send nothing while it waits', () => {
      expect(clientSent).toEqual([])
    })
  })

  describe('and the server sends a fragmented event to more peers than one event may use', () => {
    let to: string[]

    beforeEach(() => {
      to = Array.from({ length: 200 }, (_, i) => `peer-${i}`)
    })

    it('should reject naming the messages it needs', async () => {
      await expect(server.room.send('blob', 'f'.repeat(16 * 1024), { to })).rejects.toThrow(
        `Custom event 'blob' needs 2 messages for each of 200 recipients, more than the 256 one event may use`
      )
    })
  })

  describe('and the server sends an event that fits one message to more than 256 peers', () => {
    let to: string[]

    beforeEach(async () => {
      to = Array.from({ length: 600 }, (_, i) => `peer-${i}`)
      await server.room.send('blob', 'small', { to })
    })

    it('should send it as one CUSTOM_EVENT message addressed to every peer', () => {
      expect(serverSent.map(({ message, to }) => [message[0], to?.length])).toEqual([[CommsMessage.CUSTOM_EVENT, 600]])
    })
  })

  describe('and its encoded size is over the custom event limit', () => {
    let data: string

    beforeEach(() => {
      data = 'd'.repeat(payloadLengthFor(MAX_CUSTOM_EVENT_BYTES + 1))
    })

    it('should reject naming the size and the limit', async () => {
      await expect(client.room.send('blob', data)).rejects.toThrow(
        `Custom event 'blob' is ${MAX_CUSTOM_EVENT_BYTES + 1} bytes encoded, larger than the ${MAX_CUSTOM_EVENT_BYTES}-byte limit`
      )
    })

    it('should send nothing', async () => {
      await client.room.send('blob', data).catch(() => undefined)
      expect(clientSent).toEqual([])
    })
  })
})

describe('when the message bus emits a message over the engine limit', () => {
  let sent: Uint8Array[]
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    sent = []
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const bus = BinaryMessageBus<CommsMessage>((message) => {
      sent.push(message)
    })
    bus.emit(CommsMessage.CRDT, new Uint8Array(MAX_COMMS_MESSAGE_BYTES))
  })

  afterEach(() => {
    errorSpy.mockRestore()
  })

  it('should drop it instead of passing it to the engine', () => {
    expect(sent).toEqual([])
  })

  it('should log the size and the limit', () => {
    expect(errorSpy).toHaveBeenCalledWith(
      `Comms message type ${CommsMessage.CRDT} is ${MAX_COMMS_MESSAGE_BYTES + 1} bytes, over the ${MAX_COMMS_MESSAGE_BYTES}-byte limit; dropped`
    )
  })
})

describe('when fragments are reassembled', () => {
  let now: number
  let reassembler: ReturnType<typeof createEventReassembler>
  let event: Uint8Array

  beforeEach(() => {
    now = 0
    event = new Uint8Array(FRAGMENT_DATA_BYTES * 2 + 5).map((_, i) => i % 251)
    // Room for two three-fragment events per sender and three overall.
    reassembler = createEventReassembler({
      maxPendingBytesPerSender: 6 * FRAGMENT_DATA_BYTES,
      maxPendingBytes: 9 * FRAGMENT_DATA_BYTES,
      timeoutMs: 1000,
      now: () => now
    })
  })

  describe('and only part of an event arrived before the timeout', () => {
    let result: Uint8Array | undefined

    beforeEach(() => {
      const [first, second, third] = splitEvent(event, 1)
      reassembler.add('peer', first)
      reassembler.add('peer', second)
      now = 1000
      result = reassembler.add('peer', third)
    })

    it('should drop the expired part instead of completing the event', () => {
      expect(result).toBeUndefined()
    })

    it('should not start a new partial event from the late fragment', () => {
      expect(reassembler.pendingCount()).toBe(0)
    })
  })

  describe('and a sender starts more partial events than its bytes allow', () => {
    let completed: Uint8Array[]

    beforeEach(() => {
      completed = []
      const pieces = [0, 1, 2].map((id) => splitEvent(event, id))
      // The first piece of each, then the rest interleaved.
      for (const fragments of pieces) reassembler.add('peer', fragments[0])
      for (const index of [1, 2]) {
        for (const fragments of pieces) {
          const result = reassembler.add('peer', fragments[index])
          if (result) completed.push(result)
        }
      }
    })

    it('should complete the events it started', () => {
      expect(completed).toEqual([event, event])
    })

    it('should ignore the later fragments of the refused event', () => {
      expect(reassembler.pendingCount()).toBe(0)
    })
  })

  describe('and several senders start more partial events than are held overall', () => {
    beforeEach(() => {
      for (let peer = 0; peer < 5; peer++) reassembler.add(`peer-${peer}`, splitEvent(event, 1)[0])
    })

    it('should keep only what the overall bytes allow', () => {
      expect(reassembler.pendingBytes()).toBe(9 * FRAGMENT_DATA_BYTES)
    })
  })

  describe('and a fragment arrives after its event was rebuilt', () => {
    let fragments: Uint8Array[]

    beforeEach(() => {
      fragments = splitEvent(event, 1)
      for (const fragment of fragments) reassembler.add('peer', fragment)
      reassembler.add('peer', fragments[0])
    })

    it('should not start a new partial event', () => {
      expect(reassembler.pendingCount()).toBe(0)
    })
  })

  describe('and a fragment that is not the last one is short', () => {
    beforeEach(() => {
      const [first] = splitEvent(event, 1)
      reassembler.add('peer', first.subarray(0, first.byteLength - 1))
    })

    it('should ignore it', () => {
      expect(reassembler.pendingCount()).toBe(0)
    })
  })

  describe('and a fragment declares more pieces than an event may have', () => {
    beforeEach(() => {
      const [first] = splitEvent(event, 1)
      new DataView(first.buffer).setUint16(6, 1000, true)
      reassembler.add('peer', first)
    })

    it('should ignore it', () => {
      expect(reassembler.pendingCount()).toBe(0)
    })
  })

  describe('and the event is as large as a custom event may be', () => {
    let largest: Uint8Array
    let result: Uint8Array | undefined

    beforeEach(() => {
      reassembler = createEventReassembler()
      largest = new Uint8Array(MAX_CUSTOM_EVENT_BYTES).map((_, i) => i % 251)
      for (const fragment of splitEvent(largest, 1)) result = reassembler.add('peer', fragment)
    })

    it('should rebuild it', () => {
      expect(result).toEqual(largest)
    })
  })

  describe('and the event is one byte larger than a custom event may be', () => {
    let result: Uint8Array | undefined

    beforeEach(() => {
      reassembler = createEventReassembler()
      for (const fragment of splitEvent(new Uint8Array(MAX_CUSTOM_EVENT_BYTES + 1), 1)) {
        result = reassembler.add('peer', fragment) ?? result
      }
    })

    it('should not rebuild it', () => {
      expect(result).toBeUndefined()
    })
  })

  describe('and the same fragment arrives twice', () => {
    let result: Uint8Array | undefined

    beforeEach(() => {
      const fragments = splitEvent(event, 1)
      reassembler.add('peer', fragments[0])
      reassembler.add('peer', fragments[0])
      reassembler.add('peer', fragments[1])
      result = reassembler.add('peer', fragments[2])
    })

    it('should rebuild the event once', () => {
      expect(result).toEqual(event)
    })
  })
})

describe('when queued messages are taken for one tick', () => {
  let queue: PeerMessages[]
  let batch: PeerMessages[]
  const message = new Uint8Array([1])

  describe('and one message is addressed to more peers than the budget', () => {
    beforeEach(() => {
      queue = [{ data: [message], address: Array.from({ length: 600 }, (_, i) => `peer-${i}`) }]
      batch = takeSendBatch(queue, MAX_BINARY_SENDS_PER_TICK)
    })

    it('should take as many of its peers as the budget allows', () => {
      expect(batch.map(({ address }) => address.length)).toEqual([MAX_BINARY_SENDS_PER_TICK])
    })

    it('should leave the other peers queued', () => {
      expect(queue.map(({ address }) => address[0])).toEqual([`peer-${MAX_BINARY_SENDS_PER_TICK}`])
    })
  })

  describe('and the broadcast messages exceed the budget', () => {
    beforeEach(() => {
      queue = Array.from({ length: 10 }, () => ({ data: [message], address: [] }))
      batch = takeSendBatch(queue, 4)
    })

    it('should take the first ones up to the budget', () => {
      expect(batch.length).toBe(4)
    })

    it('should leave the rest queued in order', () => {
      expect(queue.length).toBe(6)
    })
  })
})

describe('when one tick queues more sends than the engine allows per tick', () => {
  let requests: number[]
  let sent: number

  // Engine sends a request takes: one per message for each address, or one when broadcast.
  function cost(request: SendBinaryRequest) {
    return request.peerData.reduce((total, { data, address }) => total + data.length * Math.max(1, address.length), 0)
  }

  beforeEach(async () => {
    requests = []
    const engine = DistEngine(undefined, { authoritativePuts: true })
    components.NetworkEntity(engine as any)
    components.NetworkParent(engine as any)
    components.Transform(engine as any)
    components.SyncComponents(engine as any)
    const { binaryMessageBus } = addSyncTransport(
      engine as any,
      async (request) => {
        requests.push(cost(request))
        return { data: [] }
      },
      async () => ({
        data: { userId: 'server', version: 1, displayName: 'server', hasConnectedWeb3: true, avatar: undefined }
      }),
      async () => ({ isServer: true }),
      'server'
    )
    const peers = Array.from({ length: 300 }, (_, i) => `peer-${i}`)
    for (let i = 0; i < 400; i++) binaryMessageBus.emit(CommsMessage.CUSTOM_EVENT_FRAGMENT, new Uint8Array(1000))
    binaryMessageBus.emit(CommsMessage.CUSTOM_EVENT, new Uint8Array(10), peers)
    for (let tick = 0; tick < 5; tick++) await engine.update(1)
    sent = requests.reduce((total, n) => total + n, 0)
  })

  it('should pass the engine at most its per-tick budget in each call', () => {
    expect(Math.max(...requests)).toBeLessThanOrEqual(MAX_BINARY_SENDS_PER_TICK)
  })

  it('should send the rest on the following ticks', () => {
    expect(sent).toBe(700)
  })
})
