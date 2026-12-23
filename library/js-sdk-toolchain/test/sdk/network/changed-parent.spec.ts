import type { CrdtMessage, Entity } from '../../../packages/@dcl/ecs/src'
import { CrdtMessageType } from '../../../packages/@dcl/ecs/src'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { readMessage } from '../../../packages/@dcl/ecs/src/serialization/crdt/message'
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

const LOW = 10
const HIGH = 20

describe.each([false, true])(
  'when the parent of a synced entity changes (with a native core: %s)',
  (withNativeCore) => {
    let a: Client
    let b: Client
    let child: Entity
    // B's copy of it
    let copy: Entity
    let parents: Record<number, Entity>

    beforeEach(async () => {
      a = await createClient('A', withNativeCore)
      b = await createClient('B', withNativeCore)
      // the lower number is LOW's, for both
      parents = { [LOW]: share(a, LOW), [HIGH]: share(a, HIGH) }
      child = share(a, 1)
    })

    async function shareChildOf(parent: number) {
      a.sync.parentEntity(child as any, parents[parent] as any)
      await settle(a, b)
      copy = entityAt(b, 1)
      expect(entityAt(b, LOW)).toBeLessThan(entityAt(b, HIGH))
      expect(b.seenAt(copy)).toBe(1 + parent)
    }

    /** Hands B what A has to send, one message a tick. */
    async function deliverOneByOne(order: (packets: Uint8Array[]) => Uint8Array[]) {
      const packets = oneByOne(a.outbox.splice(0, a.outbox.length))
      expect(packets).toHaveLength(2)
      for (const packet of order(packets)) {
        hand([packet], a, b)
        await b.engine.update(1)
      }
      await b.engine.update(1)
    }

    const moves = [
      { from: LOW, to: HIGH },
      { from: HIGH, to: LOW }
    ]
    const orders = [
      { order: 'its Transform first', arrange: (packets: Uint8Array[]) => packets },
      { order: 'its NetworkParent first', arrange: (packets: Uint8Array[]) => packets.reverse() }
    ]
    const cases = moves.flatMap((move) => orders.map((order) => ({ ...move, ...order })))

    it.each(cases)('should move it from $from to $to when $order arrives', async ({ from, to, arrange }) => {
      await shareChildOf(from)
      a.sync.parentEntity(child as any, parents[to] as any)
      await a.engine.update(1)
      await deliverOneByOne(arrange)

      expect(a.seenAt(child)).toBe(1 + to)
      expect(b.seenAt(copy)).toBe(1 + to)
      // the renderer alone is told: peers have nothing to hear of it
      expect(b.outbox).toEqual([])
    })

    it.each(moves)('should keep what a peer moves right after, from $from to $to', async ({ from, to }) => {
      await shareChildOf(from)
      a.sync.parentEntity(child as any, parents[to] as any)
      await a.engine.update(1)
      await deliverOneByOne((packets) => packets)

      b.Transform.getMutable(copy).position.x = 2
      await settle(a, b)
      expect([a.seenAt(child), b.seenAt(copy)]).toEqual([2 + to, 2 + to])

      a.Transform.getMutable(child).position.x = 3
      await settle(a, b)
      expect([a.seenAt(child), b.seenAt(copy)]).toEqual([3 + to, 3 + to])
    })

    it.each(moves)('should agree when both move it as its parent changes, from $from to $to', async ({ from, to }) => {
      await shareChildOf(from)
      a.sync.parentEntity(child as any, parents[to] as any)
      a.Transform.getMutable(child).position.x = 2
      b.Transform.getMutable(copy).position.x = 3
      await a.engine.update(1)
      await b.engine.update(1)
      await deliverOneByOne((packets) => packets)
      await settle(a, b)

      const { x } = a.Transform.get(child).position
      expect(b.Transform.get(copy).position.x).toBe(x)
      expect([a.seenAt(child), b.seenAt(copy)]).toEqual([x + to, x + to])
    })

    it.each(moves)('should take what the renderer moves afterwards, from $from to $to', async ({ from, to }) => {
      await shareChildOf(from)
      a.sync.parentEntity(child as any, parents[to] as any)
      await a.engine.update(1)
      await deliverOneByOne((packets) => packets)

      for (const x of [4, 5]) {
        b.rendererMoves(copy, x)
        await settle(a, b)
        expect(b.Transform.get(copy).position.x).toBe(x)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([x + to, x + to])
      }
      // and what the scenes do after that
      a.Transform.getMutable(child).position.x = 6
      await settle(a, b)
      expect([a.seenAt(child), b.seenAt(copy)]).toEqual([6 + to, 6 + to])
      b.Transform.getMutable(copy).position.x = 7
      await settle(a, b)
      expect([a.seenAt(child), b.seenAt(copy)]).toEqual([7 + to, 7 + to])
    })

    it.each(moves)(
      'should do so when the renderer moves it at that moment, from $from to $to',
      async ({ from, to }) => {
        await shareChildOf(from)
        a.sync.parentEntity(child as any, parents[to] as any)
        await a.engine.update(1)
        const [transform, parent] = oneByOne(a.outbox.splice(0, a.outbox.length))
        hand([transform], a, b)
        await b.engine.update(1)
        hand([parent], a, b)
        await b.engine.update(1)
        // B's renderer moves the child, with the parent it has, as B is about to tell it of the new one
        b.rendererMoves(copy, 4)
        await settle(a, b)

        const { x } = a.Transform.get(child).position
        expect(b.Transform.get(copy).position.x).toBe(x)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([x + to, x + to])
      }
    )

    it('should do so when that is its first parent', async () => {
      await settle(a, b)
      copy = entityAt(b, 1)
      a.sync.parentEntity(child as any, parents[HIGH] as any)
      await a.engine.update(1)
      deliver(a, b)
      await b.engine.update(1)
      b.rendererMoves(copy, 4)
      await settle(a, b)

      const { x } = a.Transform.get(child).position
      expect(b.Transform.get(copy).position.x).toBe(x)
      expect([a.seenAt(child), b.seenAt(copy)]).toEqual([x + HIGH, x + HIGH])
    })

    it('should tell peers of each child what the renderer said of it, when it moves two', async () => {
      const other = share(a, 100)
      a.sync.parentEntity(other as any, parents[HIGH] as any)
      await shareChildOf(LOW)

      const copyOfOther = entityAt(b, 100)
      b.rendererMoves(copy, 4)
      b.rendererMoves(copyOfOther, 104)
      await settle(a, b)
      expect([a.seenAt(child), a.seenAt(other)]).toEqual([4 + LOW, 104 + HIGH])
    })

    it('should start again with an entity that has the number of one removed', async () => {
      await shareChildOf(HIGH)
      a.sync.parentEntity(child as any, parents[LOW] as any)
      await a.engine.update(1)
      await deliverOneByOne((packets) => packets)
      a.engine.removeEntity(child)
      await settle(a, b)
      expect(b.drawn.has(copy)).toBe(false)

      const next = share(a, 2)
      a.sync.parentEntity(next as any, parents[HIGH] as any)
      await settle(a, b)
      expect([a.seenAt(next), b.seenAt(entityAt(b, 2))]).toEqual([2 + HIGH, 2 + HIGH])
    })

    it('should tell every renderer', async () => {
      const told: CrdtMessage[] = []
      b.engine.addTransport({
        type: 'renderer',
        filter: () => true,
        send: async (data) => {
          const buffer = new ReadWriteByteBuffer(data as Uint8Array)
          let message: CrdtMessage | null
          while ((message = readMessage(buffer))) told.push(message)
        }
      })
      await shareChildOf(HIGH)
      told.length = b.rendererMessages.length = 0
      a.sync.parentEntity(child as any, parents[LOW] as any)
      await a.engine.update(1)
      await deliverOneByOne((packets) => packets)

      const ofCopy = (message: CrdtMessage) =>
        message.type === CrdtMessageType.PUT_COMPONENT && message.componentId === b.Transform.componentId
      expect(told.filter(ofCopy)).toHaveLength(2)
      expect(told.filter(ofCopy)).toEqual(b.rendererMessages.filter(ofCopy))
    })

    it('should still move for the renderer once peers are no longer told of it', async () => {
      await shareChildOf(HIGH)
      a.sync.parentEntity(child as any, parents[LOW] as any)
      await a.engine.update(1)
      await deliverOneByOne((packets) => packets)

      b.NetworkEntity.deleteFrom(copy)
      b.SyncComponents.deleteFrom(copy)
      await b.engine.update(1)
      b.Transform.getMutable(copy).position.x = 2
      await b.engine.update(1)
      expect(b.drawn.get(copy)).toBe(2)
      b.rendererMoves(copy, 3)
      for (let i = 0; i < 2; i++) await b.engine.update(1)
      expect(b.Transform.get(copy).position.x).toBe(3)
      b.Transform.getMutable(copy).position.x = 4
      await b.engine.update(1)
      expect(b.drawn.get(copy)).toBe(4)
    })

    it('should keep a change of its own that crosses a reply once peers are no longer told of it', async () => {
      await shareChildOf(HIGH)
      a.sync.parentEntity(child as any, parents[LOW] as any)
      await a.engine.update(1)
      await deliverOneByOne((packets) => packets)

      b.NetworkEntity.deleteFrom(copy)
      b.SyncComponents.deleteFrom(copy)
      await b.engine.update(1)
      b.Transform.getMutable(copy).position.x = 2
      await b.engine.update(1)
      // with the timestamp the renderer has for the change that crosses it, which wins there
      b.rendererMoves(copy, 3)
      b.Transform.getMutable(copy).position.x = 4
      await b.engine.update(1)
      for (let i = 0; i < 2; i++) await b.engine.update(1)
      expect(b.drawn.get(copy)).toBe(b.Transform.get(copy).position.x)
    })

    it('should look at the children of the entities that are new or gone alone', async () => {
      await shareChildOf(HIGH)
      const looks = [jest.spyOn(b.Transform, 'getOrNull'), jest.spyOn(b.NetworkParent, 'has')]
      const lookedAt = () => looks.flatMap((look) => look.mock.calls).filter(([entity]) => entity === copy).length
      const other = share(a, 100)
      await settle(a, b)
      a.engine.removeEntity(other)
      await settle(a, b)
      expect(lookedAt()).toBe(0)

      a.engine.removeEntity(parents[HIGH])
      await settle(a, b)
      expect(lookedAt()).toBeGreaterThan(0)
      expect(b.seenAt(copy)).toBe(1)
    })

    it('should ask a core for the timestamps once for all children of a parent', async () => {
      for (let x = 101; x < 110; x++) a.sync.parentEntity(share(a, x) as any, parents[HIGH] as any)
      await shareChildOf(HIGH)
      const asked = b.ecs && jest.spyOn(b.ecs, 'timestamps')
      a.engine.removeEntity(parents[HIGH])
      await settle(a, b)
      expect(b.seenAt(copy)).toBe(1)
      for (let x = 101; x < 110; x++) expect(b.seenAt(entityAt(b, x))).toBe(x)
      if (asked) expect(asked).toHaveBeenCalledTimes(1)
    })

    it('should send a player who joins later the same state', async () => {
      await shareChildOf(HIGH)
      a.sync.parentEntity(child as any, parents[LOW] as any)
      await a.engine.update(1)
      await deliverOneByOne((packets) => packets)

      const joined = await createClient('C', withNativeCore)
      joined.outbox.push(Uint8Array.of(CommsMessage.REQ_CRDT_STATE))
      deliver(joined, b)
      await settle(b, joined)
      const theirs = entityAt(joined, 1)
      expect(joined.seenAt(theirs)).toBe(1 + LOW)

      // with the timestamps peers have, so that the next change is newer for all
      a.Transform.getMutable(child).position.x = 2
      await settle(a, b, joined)
      expect([a, b, joined].map((client) => client.seenAt(entityAt(client, 2)))).toEqual([2 + LOW, 2 + LOW, 2 + LOW])
    })

    it('should do so when its Transform is removed as it gets its first and the renderer brings that back', async () => {
      await settle(a, b)
      copy = entityAt(b, 1)
      a.rendererMoves(child, 4)
      a.rendererMoves(child, 5)
      a.sync.parentEntity(child as any, parents[HIGH] as any)
      a.Transform.deleteFrom(child)
      await settle(a, b)

      expect(a.Transform.get(child).position.x).toBe(5)
      expect([a.seenAt(child), b.seenAt(copy)]).toEqual([5 + HIGH, 5 + HIGH])
    })

    describe('and it is removed', () => {
      it.each([LOW, HIGH])('should stand by itself for both, after %i', async (from) => {
        await shareChildOf(from)
        a.sync.removeParent(child as any)
        await settle(a, b)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([1, 1])

        b.Transform.getMutable(copy).position.x = 2
        await settle(a, b)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([2, 2])
        b.rendererMoves(copy, 3)
        await settle(a, b)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([3, 3])

        a.sync.parentEntity(child as any, parents[from] as any)
        await settle(a, b)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([3 + from, 3 + from])
      })

      it.each([
        { when: 'before', ticks: 1 },
        { when: 'as', ticks: 0 }
      ])('should do so when the renderer moves it right $when', async ({ ticks }) => {
        await shareChildOf(HIGH)
        a.rendererMoves(child, 4)
        for (let i = 0; i < ticks; i++) await a.engine.update(1)
        a.sync.removeParent(child as any)
        await settle(a, b)

        const { position, parent } = a.Transform.get(child)
        expect(parent).toBe(0)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([position.x, position.x])
      })

      it('should do so when its Transform is removed too and the renderer brings that back', async () => {
        await shareChildOf(HIGH)
        // two moves, so that the last is newer than the removal
        a.rendererMoves(child, 4)
        a.rendererMoves(child, 5)
        a.sync.removeParent(child as any)
        a.Transform.deleteFrom(child)
        await settle(a, b)

        expect(a.Transform.get(child).position.x).toBe(5)
        expect([a.seenAt(child), b.seenAt(copy)]).toEqual([5, 5])
      })
    })
  }
)
