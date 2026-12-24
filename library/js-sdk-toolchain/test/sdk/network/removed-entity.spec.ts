import type { Entity } from '../../../packages/@dcl/ecs/src'
import { CrdtMessageType } from '../../../packages/@dcl/ecs/src'
import type { Client } from './clients'
import { createClient, deliver, settle } from './clients'

/** The entity `client` has for the only Transform another player shared with it. */
function copyOf(client: Client, x: number): Entity {
  for (const [entity, transform] of client.engine.getEntitiesWith(client.Transform)) {
    if (transform.position.x === x) return entity
  }
  throw new Error(`no entity at ${x}`)
}

describe('when a synced entity is removed', () => {
  let a: Client
  let b: Client

  beforeEach(async () => {
    a = await createClient('A')
    b = await createClient('B')
  })

  /** A shares an entity, and B has one of its own, never shared, with the same number. */
  async function shareWithSameNumber() {
    const shared = a.engine.addEntity()
    a.Transform.create(shared, { position: { x: 1, y: 0, z: 0 } })
    a.sync.syncEntity(shared as any, [a.Transform.componentId])

    const own = b.engine.addEntity()
    b.Transform.create(own, { position: { x: 7, y: 0, z: 0 } })
    expect(own).toBe(shared)

    await settle(a, b)
    const copy = copyOf(b, 1)
    expect(copy).not.toBe(own)
    b.rendererMessages.length = 0
    return { shared, own, copy }
  }

  it('should remove the peer copy from the renderer, and leave an unrelated entity with the same number', async () => {
    const { shared, own, copy } = await shareWithSameNumber()

    a.engine.removeEntity(shared)
    await settle(a, b)

    expect(b.Transform.has(own)).toBe(true)
    expect(b.Transform.has(copy)).toBe(false)
    expect(b.drawn.get(own)).toBe(7)
    expect(b.drawn.has(copy)).toBe(false)
    expect(b.rendererMessages.filter(($) => $.entityId === own)).toEqual([])
    expect(b.rendererMessages).toContainEqual(
      expect.objectContaining({ type: CrdtMessageType.DELETE_ENTITY, entityId: copy })
    )
  })

  it('should not give an unrelated entity a value that arrives with the removal', async () => {
    const { shared, own, copy } = await shareWithSameNumber()

    a.Transform.getMutable(shared).position.x = 2
    await a.engine.update(1)
    a.engine.removeEntity(shared)
    await a.engine.update(1)
    deliver(a, b)
    await settle(a, b)

    expect(b.drawn.get(own)).toBe(7)
    expect(b.drawn.has(copy)).toBe(false)
    expect(b.rendererMessages.filter(($) => $.entityId === own)).toEqual([])
  })

  it('should not touch an unrelated entity when a shared one is made and removed before the peer reads of it', async () => {
    const shared = a.engine.addEntity()
    a.Transform.create(shared, { position: { x: 1, y: 0, z: 0 } })
    a.sync.syncEntity(shared as any, [a.Transform.componentId])
    const own = b.engine.addEntity()
    b.Transform.create(own, { position: { x: 7, y: 0, z: 0 } })
    expect(own).toBe(shared)
    await b.engine.update(1)

    await a.engine.update(1)
    a.engine.removeEntity(shared)
    await settle(a, b)

    expect(Array.from(b.engine.getEntitiesWith(b.Transform), ([entity]) => entity)).toEqual([own])
    expect(Array.from(b.drawn)).toEqual([[own, 7]])
  })

  it('should not send the renderer a change of the camera for an entity synced with the id 2', async () => {
    const [ofA, ofB] = [a, b].map((client) => {
      const entity = client.engine.addEntity()
      client.Transform.create(entity, { position: { x: 1, y: 0, z: 0 } })
      client.sync.syncEntity(entity as any, [client.Transform.componentId], 2)
      return entity
    })
    await settle(a, b)
    b.rendererMessages.length = 0

    a.Transform.getMutable(ofA).position.x = 2
    await a.engine.update(1)
    a.engine.removeEntity(ofA)
    await settle(a, b)

    expect(b.Transform.has(ofB)).toBe(false)
    expect(b.drawn.has(ofB)).toBe(false)
    expect(b.rendererMessages.filter(($) => $.entityId === b.engine.CameraEntity)).toEqual([])
  })
})
