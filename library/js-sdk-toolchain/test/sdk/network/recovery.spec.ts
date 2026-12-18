import { createPublisher, createRecovery } from '../../../packages/@dcl/sdk/network/recovery'
import { CommsMessage } from '../../../packages/@dcl/sdk/network/binary-message-bus'

function setup() {
  const events: string[] = []
  const progress = jest.fn()
  const client = createRecovery(
    () => events.push('request'),
    (chunks, replace) =>
      events.push((replace ? 'replace ' : 'install ') + chunks.flatMap((c) => Array.from(c)).join(',')),
    (bytes) => events.push('delta ' + bytes[0]),
    () => events.push('applied'),
    progress
  )
  client.onServerReady(() => events.push('ready'))
  client.onServerDisconnected(() => events.push('paused'))
  return { client, events, progress, server: createPublisher() }
}

it('waits for every distinct chunk and applies intervening changes before readiness', () => {
  const { client, events, server } = setup()
  const parts = server.snapshot(client.request(), [Uint8Array.of(1), Uint8Array.of(2)])
  client.receivePart(parts[1])
  client.receivePart(parts[1])
  client.receive(server.tag(Uint8Array.of(CommsMessage.CRDT, 3)).subarray(1), false)
  client.tick(0.1)
  expect(events).toEqual([])
  client.receivePart(parts[0])
  expect(events).toEqual(['install 1,2', 'delta 3'])
  client.tick(0.1)
  expect(events).toEqual(['install 1,2', 'delta 3', 'applied', 'ready'])
})

it('recovers in the same room and ignores delayed replies and old server updates', () => {
  const { client, events, server } = setup()
  const old = server.snapshot(client.request(), [Uint8Array.of(1)])[0]
  client.receivePart(old)
  client.tick(0.1)
  const replacement = createPublisher()
  client.heartbeat(replacement.heartbeat())
  client.receivePart(old)
  client.receivePart(replacement.snapshot(client.request(), [Uint8Array.of(2)])[0])
  client.receive(server.tag(Uint8Array.of(CommsMessage.CRDT, 3)).subarray(1), false)
  client.tick(0.1)
  expect(events).toEqual(['install 1', 'applied', 'ready', 'paused', 'request', 'replace 2', 'applied', 'ready'])
})

it('pauses on silence and requests another snapshot on a missing broadcast', () => {
  const { client, events, server } = setup()
  client.receivePart(server.snapshot(client.request(), [])[0])
  client.tick(0.1)
  client.tick(9)
  expect(events.slice(-2)).toEqual(['paused', 'request'])
  client.receivePart(server.snapshot(client.request(), [])[0])
  client.tick(0.1)
  server.tag(Uint8Array.of(CommsMessage.CRDT, 1))
  client.heartbeat(server.heartbeat())
  expect(events.slice(-2)).toEqual(['paused', 'request'])
})

it('extends the retry timer only for new parts and replays duplicate broadcasts once', () => {
  const { client, events, progress, server } = setup()
  const parts = server.snapshot(client.request(), [Uint8Array.of(1), Uint8Array.of(2)])
  client.receivePart(parts[0])
  client.receivePart(parts[0])
  const update = server.tag(Uint8Array.of(CommsMessage.CRDT, 3)).subarray(1)
  client.receive(update, false)
  client.receive(update, false)
  expect(progress).toHaveBeenCalledTimes(1)
  client.receivePart(parts[1])
  client.tick(0.1)
  expect(events).toEqual(['install 1,2', 'delta 3', 'applied', 'ready'])
})
