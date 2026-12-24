import type { Entity } from '../../../packages/@dcl/ecs/src'
import { CommsMessage } from '../../../packages/@dcl/sdk/network/binary-message-bus'
import type { Client } from './clients'
import { createClient, deliver, hand, oneByOne, settle } from './clients'

function at(x: number) {
  return { position: { x, y: 0, z: 0 } }
}

function share(client: Client, x: number): Entity {
  const entity = client.engine.addEntity()
  client.Transform.create(entity, at(x))
  client.sync.syncEntity(entity as any, [client.Transform.componentId])
  return entity
}

/** The entity `client` has whose Transform is at `x`. */
function entityAt(client: Client, x: number): Entity {
  for (const [entity, transform] of client.engine.getEntitiesWith(client.Transform)) {
    if (transform.position.x === x) return entity
  }
  throw new Error(`no entity at ${x}`)
}

describe('when a synced entity is the child of another', () => {
  let a: Client
  let b: Client
  // of A, and B's own entity with the parent's number, which is never shared
  let parent: Entity
  let child: Entity
  let own: Entity

  beforeEach(async () => {
    a = await createClient('A')
    b = await createClient('B')
    own = b.engine.addEntity()
    b.Transform.create(own, at(700))
  })

  async function shareFamily() {
    parent = share(a, 10)
    child = share(a, 1)
    a.sync.parentEntity(child as any, parent as any)
    expect(parent).toBe(own)
    await settle(a, b)
    expect(a.seenAt(child)).toBe(11)
    expect(b.seenAt(entityAt(b, 1))).toBe(11)
  }

  it('should show a child that moves after its parent was removed where the player who removed it sees it', async () => {
    await shareFamily()

    a.engine.removeEntity(parent)
    await settle(a, b)
    expect(b.seenAt(entityAt(b, 1))).toBe(a.seenAt(child))

    a.Transform.getMutable(child).position.x = 2
    await settle(a, b)

    expect(a.seenAt(child)).toBe(2)
    expect(b.seenAt(entityAt(b, 2))).toBe(2)
    expect(b.parents.get(entityAt(b, 2))).toBeUndefined()
    expect(b.seenAt(own)).toBe(700)
  })

  it('should do so when the peer moves the child', async () => {
    await shareFamily()
    a.engine.removeEntity(parent)
    await settle(a, b)

    b.Transform.getMutable(entityAt(b, 1)).position.x = 2
    await settle(a, b)

    expect(b.seenAt(entityAt(b, 2))).toBe(2)
    expect(a.seenAt(child)).toBe(2)
  })

  it('should do so when the parent is removed in the tick the child moves', async () => {
    await shareFamily()

    a.Transform.getMutable(child).position.x = 2
    a.engine.removeEntity(parent)
    await settle(a, b)

    expect(a.seenAt(child)).toBe(2)
    expect(b.seenAt(entityAt(b, 2))).toBe(2)
    expect(b.seenAt(own)).toBe(700)
  })

  it.each(['A', 'B'])('should do so for a player who joins later and is sent the state by %s', async (sentBy) => {
    await shareFamily()
    a.engine.removeEntity(parent)
    await settle(a, b)
    a.Transform.getMutable(child).position.x = 2
    await settle(a, b)

    const joined = await createClient('C')
    // more than there are shared entities, so that no number of theirs is free
    const owned = Array.from({ length: 4 }, () => joined.engine.addEntity())
    for (const entity of owned) joined.Transform.create(entity, at(700))
    joined.outbox.push(Uint8Array.of(CommsMessage.REQ_CRDT_STATE))
    const sender = sentBy === 'A' ? a : b
    deliver(joined, sender)
    await settle(sender, joined)
    expect(joined.seenAt(entityAt(joined, 2))).toBe(2)

    a.Transform.getMutable(child).position.x = 3
    await settle(a, joined)
    expect(a.seenAt(child)).toBe(3)
    expect(joined.seenAt(entityAt(joined, 3))).toBe(3)
    for (const entity of owned) expect(joined.seenAt(entity)).toBe(700)
  })

  it('should attach the child once its NetworkParent arrives, when that comes after its Transform', async () => {
    child = share(a, 1)
    parent = share(a, 10)
    a.sync.parentEntity(child as any, parent as any)
    await a.engine.update(1)

    const packets = oneByOne(a.outbox.splice(0, a.outbox.length))
    expect(packets.length).toBeGreaterThan(4)
    for (const packet of packets) {
      hand([packet], a, b)
      await b.engine.update(1)
    }
    await b.engine.update(1)

    expect(b.parents.get(entityAt(b, 1))).toBe(entityAt(b, 10))
    expect(b.seenAt(entityAt(b, 1))).toBe(a.seenAt(child))
    // the renderer alone is told: peers have nothing to hear of it
    expect(b.outbox).toEqual([])
  })

  it('should attach the child once its parent arrives, when that comes last', async () => {
    const c = await createClient('C')
    parent = share(a, 10)
    await a.engine.update(1)
    const late = a.outbox.splice(0, a.outbox.length)
    hand(late, a, c)
    await c.engine.update(1)
    await c.engine.update(1)

    const childOfC = share(c, 1)
    c.sync.parentEntity(childOfC as any, entityAt(c, 10) as any)
    await c.engine.update(1)
    deliver(c, b)
    await b.engine.update(1)
    await b.engine.update(1)
    // with nothing to attach it to yet, and never to what has the parent's number here
    expect(b.seenAt(entityAt(b, 1))).toBe(1)

    hand(late, a, b)
    await b.engine.update(1)
    await b.engine.update(1)
    expect(b.parents.get(entityAt(b, 1))).toBe(entityAt(b, 10))
    expect(b.seenAt(entityAt(b, 1))).toBe(c.seenAt(childOfC))
    expect(b.outbox).toEqual([])
  })

  it('should attach the child once this scene makes the parent itself, with an id both share', async () => {
    const ofA = a.engine.addEntity()
    a.Transform.create(ofA, at(10))
    a.sync.syncEntity(ofA as any, [a.Transform.componentId], 3)
    child = share(a, 1)
    a.sync.parentEntity(child as any, ofA as any)
    await a.engine.update(1)

    // all but what A says of the parent, which has the id 3 of no player in particular
    const packets = oneByOne(a.outbox.splice(0, a.outbox.length))
    hand(
      packets.filter((packet) => new DataView(packet.buffer, packet.byteOffset).getUint32(9, true) !== 3),
      a,
      b
    )
    await b.engine.update(1)
    await b.engine.update(1)
    expect(b.seenAt(entityAt(b, 1))).toBe(1)

    const ofB = b.engine.addEntity()
    b.Transform.create(ofB, at(10))
    b.sync.syncEntity(ofB as any, [b.Transform.componentId], 3)
    await b.engine.update(1)
    expect(b.parents.get(entityAt(b, 1))).toBe(ofB)
    expect(b.seenAt(entityAt(b, 1))).toBe(11)
  })
})
