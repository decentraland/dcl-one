import type { Entity } from '../../../packages/@dcl/ecs/src'
import type { Client } from './clients'
import { createClient, deliver, settle } from './clients'

describe('when a synced component is changed between two ticks', () => {
  let a: Client
  let b: Client
  let ofA: Entity
  let ofB: Entity

  beforeEach(async () => {
    a = await createClient('A')
    b = await createClient('B')
    ;[ofA, ofB] = [a, b].map((client) => {
      const entity = client.engine.addEntity()
      client.Transform.create(entity)
      client.sync.syncEntity(entity as any, [client.Transform.componentId], 9000)
      return entity
    })
    await settle(a, b)
  })

  function move(client: Client, entity: Entity, x: number) {
    client.Transform.getMutable(entity).position.x = x
  }

  function replace(client: Client, entity: Entity, x: number) {
    client.Transform.createOrReplace(entity, { position: { x, y: 0, z: 0 } })
  }

  // Both players change the entity in the same tick, so both messages have the same timestamp and
  // the greater bytes win: A takes B's. Before A's reaches B, B changes the entity again.
  async function crossedWith(sentByA: number, sentByB: number, changeAgain: () => void) {
    move(a, ofA, sentByA)
    move(b, ofB, sentByB)
    await a.engine.update(1)
    await b.engine.update(1)
    deliver(a, b)
    deliver(b, a)
    // reads the messages, which the next tick applies
    await a.engine.update(1)
    await b.engine.update(1)
    changeAgain()
    await settle(a, b)
  }

  const x = (client: Client, entity: Entity) => client.Transform.getOrNull(entity)?.position.x

  // As bytes, lowest first, a float of 4 (0, 0, 128, 64) is greater than one of 8 (0, 0, 0, 65),
  // and 8 greater than one of 2 (0, 0, 0, 64).
  it.each([
    ['getMutable', () => move(b, ofB, 2)],
    ['createOrReplace', () => replace(b, ofB, 2)],
    ['deleteFrom', () => b.Transform.deleteFrom(ofB)]
  ])('should leave both players with the same value after a change by %s', async (_, changeAgain) => {
    await crossedWith(8, 4, changeAgain)

    expect(x(a, ofA)).toBe(x(b, ofB))
    expect(a.drawn.get(ofA)).toBe(x(a, ofA))
    expect(b.drawn.get(ofB)).toBe(x(b, ofB))
  })

  it('should send nothing more when only the peer changed the component', async () => {
    move(a, ofA, 4)
    await a.engine.update(1)
    deliver(a, b)
    await b.engine.update(1)
    // taken to be changed, and left as it is
    b.Transform.getMutable(ofB)
    await b.engine.update(1)
    await b.engine.update(1)

    expect(x(b, ofB)).toBe(4)
    expect(b.outbox).toEqual([])
  })
})
