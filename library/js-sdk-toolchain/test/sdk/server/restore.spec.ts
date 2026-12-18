import { BinaryMessageBus } from '../../../packages/@dcl/sdk/network/binary-message-bus'
import { createPublisher, createRecovery } from '../../../packages/@dcl/sdk/network/recovery'
import { createServerValidator } from '../../../packages/@dcl/sdk/network/server'
import { createServerClosing } from '../../../packages/@dcl/sdk/network/server-closing'
import { engineToCrdt } from '../../../packages/@dcl/sdk/network/state'
import { createSnapshotIndex } from '../../../packages/@dcl/sdk/network/snapshot'
import { Engine, Schemas, type Transport } from '../../../packages/@dcl/ecs/dist'
import * as components from '../../../packages/@dcl/ecs/dist/components'
import { captureCheckpoint, scheduleCheckpoints } from '../../../packages/@dcl/sdk/server/checkpoint'
import { recover } from '../../../packages/@dcl/sdk/server/restore'
import { isStarting } from '../../../packages/@dcl/sdk/network/startup'

function world() {
  const engine = Engine(undefined, { authoritativePuts: true })
  const network = components.NetworkEntity(engine)
  const transform = components.Transform(engine)
  const score = engine.defineComponent('round-score', { value: Schemas.Int })
  return { engine, network, transform, score }
}

function checkpoint() {
  const source = world()
  const parent = source.engine.addEntity()
  const child = source.engine.addEntity()
  source.network.create(parent, { networkId: 1, entityId: parent })
  source.network.create(child, { networkId: 1, entityId: child })
  source.score.create(child, { value: 42 })
  source.transform.create(child, { parent })
  return JSON.parse(JSON.stringify(captureCheckpoint(source.engine, () => ({ round: 7, child }))))
}

function setup(value: unknown) {
  const target = world()
  target.engine.addEntity()
  const storage = { get: jest.fn().mockResolvedValue(value), set: jest.fn().mockResolvedValue(true) }
  const initialize = jest.fn()
  const restore = jest.fn()
  const listen = jest.fn().mockReturnValue(() => {})
  const start = () => recover(target.engine, storage, listen, { key: 'room', initialize, restore })
  return { ...target, storage, initialize, restore, listen, start }
}

it('restores a saved world with different local IDs and waits for scene rebinding', async () => {
  const snapshot = checkpoint()
  const target = setup(snapshot)
  target.restore.mockImplementation(() => expect(isStarting(target.engine)).toBe(true))
  const result = await target.start()
  expect(target.storage.get).toHaveBeenCalledWith('sdk-checkpoint-v1-room', { fresh: true })
  expect(result.restored).toBe(true)
  expect(target.initialize).not.toHaveBeenCalled()
  expect(isStarting(target.engine)).toBe(false)
  const [game, ids] = target.restore.mock.calls[0]
  expect(game.round).toBe(7)
  const child = ids.get(game.child)
  expect(child).not.toBe(game.child)
  expect(target.score.get(child).value).toBe(42)
  expect(target.network.get(child).entityId).toBe(game.child)
  expect(target.transform.get(child).parent).toBe(ids.get(snapshot.entities[0].local))
  await result.save()
  expect(target.storage.set).toHaveBeenCalledTimes(1)
  result.stop()
})

it('only initializes a fresh game after confirmed absence', async () => {
  const target = setup(null)
  expect((await target.start()).restored).toBe(false)
  expect(target.initialize).toHaveBeenCalledTimes(1)
  expect(target.restore).not.toHaveBeenCalled()
})

it('leaves the server unavailable and storage untouched on read failure', async () => {
  const target = setup(null)
  target.storage.get.mockRejectedValue(new Error('unavailable'))
  await expect(target.start()).rejects.toThrow('unavailable')
  expect(target.initialize).not.toHaveBeenCalled()
  expect(isStarting(target.engine)).toBe(true)
  expect(target.listen).not.toHaveBeenCalled()
})

it('rejects an invalid component before allocating any entities', async () => {
  const value = checkpoint()
  value.entities[1].components.push([123456789, '00'])
  const target = setup(value)
  await expect(target.start()).rejects.toThrow('Unsupported checkpoint component')
  expect(Array.from(target.engine.getEntitiesWith(target.network))).toHaveLength(0)
  expect(target.listen).not.toHaveBeenCalled()
})

function player() {
  const { engine, network, score } = world()
  const transport: Transport = { type: 'network', filter: () => false, send: async () => {} }
  engine.addTransport(transport)
  const binaryMessageBus = BinaryMessageBus(jest.fn())
  const validator = createServerValidator({ engine, binaryMessageBus })
  const index = createSnapshotIndex(engine)
  const events: string[] = []
  const client = createRecovery(
    () => events.push('request'),
    (chunks, replace) => {
      index.replace(chunks)
      for (const part of chunks) {
        transport.onmessage!(validator.processClientMessages(part, 'authoritative-server', replace))
      }
    },
    jest.fn(),
    jest.fn(),
    jest.fn()
  )
  client.onServerDisconnected(() => events.push('pause'))
  client.onServerReady(() => {
    const scores = Array.from(engine.getEntitiesWith(network, score), ([, , points]) => points.value)
    events.push('ready ' + scores.join(','))
  })
  return {
    events,
    async sync(server: ReturnType<typeof createPublisher>, source: ReturnType<typeof world>) {
      client.heartbeat(server.heartbeat())
      for (const part of server.snapshot(client.request(), engineToCrdt(source.engine, true))) {
        client.receivePart(part)
      }
      await engine.update(0.1)
      client.tick(0.1)
    }
  }
}

it('resumes two players from the shutdown checkpoint after same-room replacement', async () => {
  const source = world()
  const entity = source.engine.addEntity()
  source.network.create(entity, { networkId: 1, entityId: entity })
  source.score.create(entity, { value: 7 })
  const players = [player(), player()]
  const original = createPublisher()
  await source.engine.update(0.1)
  for (const peer of players) await peer.sync(original, source)

  const closing = createServerClosing(BinaryMessageBus(jest.fn()))
  const storage = { set: jest.fn().mockResolvedValue(true), get: jest.fn() }
  const schedule = scheduleCheckpoints(source.engine, storage, closing.onServerClosing, {
    key: 'room',
    capture: () => ({ round: 3 })
  })
  source.score.getMutable(entity).value = 42
  await closing.broadcast({ reason: 'shutdown', deadlineMs: Date.now() + 60000 }, async () => {})
  closing.publishPending()
  expect(storage.set).toHaveBeenCalledTimes(1)
  schedule.stop()

  const replacement = world()
  replacement.engine.addEntity()
  storage.get.mockResolvedValue(JSON.parse(JSON.stringify(storage.set.mock.calls[0][1])))
  const restore = jest.fn()
  const result = await recover(replacement.engine, storage, () => () => {}, {
    key: 'room',
    initialize: jest.fn(),
    restore
  })
  expect(restore.mock.calls[0][0]).toEqual({ round: 3 })
  const next = createPublisher()
  await replacement.engine.update(0.1)
  for (const peer of players) {
    await peer.sync(next, replacement)
    expect(peer.events).toEqual(['request', 'ready 7', 'pause', 'request', 'ready 42'])
  }
  result.stop()
})
