import { Engine, Schemas } from '../../../packages/@dcl/ecs/dist'
import * as components from '../../../packages/@dcl/ecs/dist/components'
import { captureCheckpoint } from '../../../packages/@dcl/sdk/server/checkpoint'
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
