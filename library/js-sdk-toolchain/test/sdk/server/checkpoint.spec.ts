import { engine, NetworkEntity, Schemas } from '../../../packages/@dcl/ecs/dist'
import { scheduleCheckpoints } from '../../../packages/@dcl/sdk/server/checkpoint'
import type { ServerClosing } from '../../../packages/@dcl/sdk/network/server-closing'

function setup(capture = () => ({ score: 7 }), succeeds = true) {
  const set = jest.fn(async (_key: string, _value: unknown) => succeeds)
  const unsubscribe = jest.fn()
  const onError = jest.fn()
  let close!: (notice: ServerClosing) => void
  const schedule = scheduleCheckpoints(
    engine,
    { set },
    (listener) => {
      close = listener
      return unsubscribe
    },
    { key: 'room-1', intervalSeconds: 5, capture, onError }
  )
  return {
    set,
    schedule,
    unsubscribe,
    onError,
    close: () => close({ reason: 'shutdown', deadlineMs: Date.now() + 1000 })
  }
}

it('takes one final snapshot of network entities and registered game data', async () => {
  const score = engine.defineComponent('score-test', { points: Schemas.Int })
  const entity = engine.addEntity()
  const local = engine.addEntity()
  NetworkEntity.create(entity, { networkId: 1, entityId: entity })
  score.create(entity, { points: 100 })
  score.create(local, { points: 10 })
  const { set, schedule, close, unsubscribe } = setup()
  await engine.update(5)
  expect(set).toHaveBeenCalledTimes(1)
  score.getMutable(entity).points = 200
  close()
  close()
  await engine.update(6)
  expect(set).toHaveBeenCalledTimes(2)
  expect(set.mock.calls[1][1]).toMatchObject({
    version: 1,
    game: { score: 7 },
    entities: [{ local: entity, components: [[score.componentId, expect.any(String)]] }]
  })
  expect(set.mock.calls[1][1]).not.toEqual(set.mock.calls[0][1])
  schedule.stop()
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})

it('reports rejected storage writes and invalid game data', async () => {
  const failed = setup(undefined, false)
  await expect(failed.schedule.save()).rejects.toThrow('write failed')
  failed.schedule.stop()
  const invalid = setup(() => ({ score: Infinity }))
  invalid.close()
  await Promise.resolve()
  expect(invalid.onError).toHaveBeenCalled()
  expect(invalid.set).not.toHaveBeenCalled()
  invalid.schedule.stop()
})
