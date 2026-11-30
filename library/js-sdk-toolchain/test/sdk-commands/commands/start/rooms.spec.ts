import { createTestMetricsComponent } from '@well-known-components/metrics'
import { createRecordConfigComponent } from '@well-known-components/env-config-provider'

import {
  createRoomsComponent,
  roomsMetrics
} from '../../../../packages/@dcl/sdk-commands/src/commands/start/server/rooms'
import { WsPacket } from '../../../../packages/@dcl/sdk-commands/src/generated/decentraland/kernel/comms/rfc5/ws_comms.gen'

class FakeSocket {
  readonly OPEN = 1
  readyState = 1
  bufferedAmount = 0
  isPaused = false
  sent: WsPacket[] = []
  closed = false
  private handlers = new Map<string, ((...args: any[]) => void)[]>()

  on(event: string, handler: (...args: any[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
  }

  emit(event: string, ...args: any[]) {
    for (const handler of this.handlers.get(event) ?? []) handler(...args)
  }

  send(message: Uint8Array, callback?: (err?: Error) => void) {
    this.sent.push(WsPacket.decode(message))
    callback?.()
  }

  terminate() {
    this.closed = true
  }

  // As with the `ws` library, closing starts the closing handshake; the 'close' event comes
  // later, when the test emits it.
  close() {
    this.closed = true
    this.readyState = 2
  }

  receive(packet: WsPacket) {
    this.emit('message', Buffer.from(WsPacket.encode(packet).finish()))
  }

  cases() {
    return this.sent.map((packet) => packet.message?.$case)
  }
}

async function createRooms() {
  const logger = { debug: jest.fn(), info: jest.fn(), error: jest.fn(), warn: jest.fn(), log: jest.fn() }
  return createRoomsComponent({
    logs: { getLogger: () => logger },
    metrics: createTestMetricsComponent(roomsMetrics),
    config: createRecordConfigComponent({})
  })
}

function join(rooms: Awaited<ReturnType<typeof createRooms>>, address: string) {
  const socket = new FakeSocket()
  rooms.addSocketToRoom(socket as any, address, 'room-1')
  return socket
}

describe('preview comms rooms', () => {
  it('relays a peer update to the rest of the room, from the sender alias', async () => {
    const rooms = await createRooms()
    const alice = join(rooms, '0xa')
    const bob = join(rooms, '0xb')
    const body = new Uint8Array([1, 2, 3])

    alice.receive({
      message: {
        $case: 'peerUpdateMessage',
        peerUpdateMessage: { fromAlias: 0, body, unreliable: false, recipients: ['0xb'] }
      }
    })

    const relayed = bob.sent[bob.sent.length - 1].message
    expect(relayed).toEqual({
      $case: 'peerUpdateMessage',
      peerUpdateMessage: { fromAlias: 1, body, unreliable: false, recipients: [] }
    })
    expect(alice.cases()).not.toContain('peerUpdateMessage')
  })

  it('welcomes a peer with the ones already there and announces it to them', async () => {
    const rooms = await createRooms()
    const alice = join(rooms, '0xa')
    const bob = join(rooms, '0xb')

    expect(bob.sent[0].message).toEqual({
      $case: 'welcomeMessage',
      welcomeMessage: { alias: 2, peerIdentities: { 1: '0xa' } }
    })
    expect(alice.sent[alice.sent.length - 1].message).toEqual({
      $case: 'peerJoinMessage',
      peerJoinMessage: { alias: 2, address: '0xb' }
    })
  })

  it('replaces an older session of the same address and announces its leave once', async () => {
    const rooms = await createRooms()
    const first = join(rooms, '0xa')
    const bob = join(rooms, '0xb')

    join(rooms, '0xa')
    expect(first.cases()).toContain('peerKicked')
    expect(first.closed).toBe(true)

    // The replaced socket's 'close' arrives after the new session is registered.
    first.emit('close')

    expect(bob.cases().filter((c) => c === 'peerLeaveMessage')).toHaveLength(1)
    expect(rooms.isAddressConnected('0xa')).toBe(true)
  })

  it('announces a peer that disconnects and forgets its address', async () => {
    const rooms = await createRooms()
    const alice = join(rooms, '0xa')
    const bob = join(rooms, '0xb')

    bob.emit('close')

    expect(alice.sent[alice.sent.length - 1].message).toEqual({
      $case: 'peerLeaveMessage',
      peerLeaveMessage: { alias: 2 }
    })
    expect(rooms.isAddressConnected('0xb')).toBe(false)
  })

  it('keeps a peer that sends something other than a peer update', async () => {
    const rooms = await createRooms()
    const alice = join(rooms, '0xa')

    alice.emit('message', Buffer.from([0xff, 0xff, 0xff]))

    expect(alice.closed).toBe(false)
    expect(rooms.isAddressConnected('0xa')).toBe(true)
  })
})
