import { Engine, Schemas } from '../../../packages/@dcl/ecs/src'
import {
  BinaryMessageBus,
  CommsMessage,
  encodeString,
  MAX_COMMS_MESSAGE_BYTES
} from '../../../packages/@dcl/sdk/src/network/binary-message-bus'
import { Room, registerMessages, setGlobalRoom } from '../../../packages/@dcl/sdk/src/network/events/implementation'
import { encodeEvent } from '../../../packages/@dcl/sdk/src/network/events/protocol'
import {
  createEventReassembler,
  FRAGMENT_DATA_BYTES,
  MAX_CUSTOM_EVENT_BYTES,
  MAX_WHOLE_EVENT_BYTES,
  splitEvent
} from '../../../packages/@dcl/sdk/src/network/events/fragments'
import { AUTH_SERVER_PEER_ID } from '../../../packages/@dcl/sdk/src/network/message-bus-sync'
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

  describe('and the server sends a fragmented event to more peers than its share of the send budget', () => {
    let to: string[]

    beforeEach(() => {
      to = Array.from({ length: 200 }, (_, i) => `peer-${i}`)
    })

    it('should throw synchronously naming the messages it needs', () => {
      expect(() => server.room.send('blob', 'f'.repeat(16 * 1024), { to })).toThrow(
        `Custom event 'blob' needs 2 messages for each of 200 recipients, more than the 256 one event may use`
      )
    })
  })

  describe('and its encoded size is over the custom event limit', () => {
    let data: string

    beforeEach(() => {
      data = 'd'.repeat(payloadLengthFor(MAX_CUSTOM_EVENT_BYTES + 1))
    })

    it('should throw synchronously naming the size and the limit', () => {
      expect(() => client.room.send('blob', data)).toThrow(
        `Custom event 'blob' is ${MAX_CUSTOM_EVENT_BYTES + 1} bytes encoded, larger than the ${MAX_CUSTOM_EVENT_BYTES}-byte limit`
      )
    })

    it('should send nothing', () => {
      try {
        void client.room.send('blob', data)
      } catch {}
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
    reassembler = createEventReassembler({ maxPendingPerSender: 2, maxPending: 3, timeoutMs: 1000, now: () => now })
    event = new Uint8Array(FRAGMENT_DATA_BYTES * 2 + 5).map((_, i) => i % 251)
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
  })

  describe('and a sender starts more partial events than it may hold', () => {
    beforeEach(() => {
      for (let id = 0; id < 5; id++) reassembler.add('peer', splitEvent(event, id)[0])
    })

    it('should keep only the newest ones for that sender', () => {
      expect(reassembler.pendingCount()).toBe(2)
    })
  })

  describe('and several senders start more partial events than are held overall', () => {
    beforeEach(() => {
      for (let peer = 0; peer < 5; peer++) reassembler.add(`peer-${peer}`, splitEvent(event, 1)[0])
    })

    it('should keep only the overall limit', () => {
      expect(reassembler.pendingCount()).toBe(3)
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
