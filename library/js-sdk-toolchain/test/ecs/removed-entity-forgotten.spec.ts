import type { CrdtMessage, Entity } from '../../packages/@dcl/ecs/src'
import { CrdtMessageType, Engine } from '../../packages/@dcl/ecs/src'
import * as components from '../../packages/@dcl/ecs/src/components'
import { EntityUtils } from '../../packages/@dcl/ecs/src/engine/entity'
import { ReadWriteByteBuffer } from '../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { DeleteEntity, PutComponentOperation } from '../../packages/@dcl/ecs/src/serialization/crdt'
import { readMessage } from '../../packages/@dcl/ecs/src/serialization/crdt/message'
import type { BuiltWith, Transport } from '../../packages/@dcl/ecs/src/systems/crdt/types'
import type { Client } from '../sdk/network/clients'
import { createClient, settle } from '../sdk/network/clients'

function readAll(bytes: Uint8Array): CrdtMessage[] {
  const messages: CrdtMessage[] = []
  const buffer = new ReadWriteByteBuffer(bytes)
  for (let message = readMessage(buffer); message; message = readMessage(buffer)) messages.push(message)
  return messages
}

/** An engine and a renderer that keeps what it is sent, and says what a test has it say. */
function start(builtWith?: BuiltWith) {
  const engine = Engine(undefined, builtWith)
  const Transform = components.Transform(engine)
  const sent: CrdtMessage[] = []
  const transport: Transport = {
    type: 'renderer',
    allowReservedEntities: true,
    filter: () => true,
    send: async (message) => {
      sent.push(...readAll(message as Uint8Array))
    }
  }
  engine.addTransport(transport)

  function put(entity: Entity, timestamp: number) {
    const value = new ReadWriteByteBuffer()
    Transform.schema.serialize(Transform.schema.create(), value)
    const buffer = new ReadWriteByteBuffer()
    PutComponentOperation.write(entity, timestamp, Transform.componentId, value.toBinary(), buffer)
    transport.onmessage!(buffer.toBinary())
  }

  function remove(entity: Entity) {
    const buffer = new ReadWriteByteBuffer()
    DeleteEntity.write(entity, buffer)
    transport.onmessage!(buffer.toBinary())
  }

  /** What the component has a timestamp for: a dump has a message for each. */
  function kept(): { entityId: Entity; timestamp: number }[] {
    const buffer = new ReadWriteByteBuffer()
    Transform.dumpCrdtStateToBuffer(buffer)
    return readAll(buffer.toBinary()).map(({ entityId, timestamp }: any) => ({ entityId, timestamp }))
  }

  return { engine, Transform, sent, put, remove, kept }
}

describe.each([
  ['the engine', undefined],
  ['the engine for a bundle of the authoritative SDK', { authoritativePuts: true }]
])('when an entity is removed from %s', (_name, builtWith) => {
  let world: ReturnType<typeof start>
  let entity: Entity

  beforeEach(async () => {
    world = start(builtWith)
    entity = world.engine.addEntity()
    world.Transform.create(entity)
    await world.engine.update(1)
    world.sent.length = 0
  })

  describe('and the scene removed it', () => {
    let changes: unknown[]

    beforeEach(async () => {
      changes = []
      world.Transform.onChange(entity, (value) => changes.push(value))
      world.engine.removeEntity(entity)
      await world.engine.update(1)
    })

    it('should send the deletes, call the callbacks and then keep no timestamp of it', () => {
      expect(world.sent).toEqual([
        expect.objectContaining({ type: CrdtMessageType.DELETE_COMPONENT, entityId: entity, timestamp: 2 }),
        expect.objectContaining({ type: CrdtMessageType.DELETE_ENTITY, entityId: entity })
      ])
      expect(changes).toEqual([undefined, undefined])
      expect(world.kept()).toEqual([])
    })

    it('should call the callbacks for a component made again on it', async () => {
      changes.length = 0
      world.Transform.create(entity)
      await world.engine.update(1)
      expect(changes).toEqual([expect.objectContaining({ parent: 0 })])
    })

    it('should not take a message about it that arrives later', async () => {
      world.put(entity, 9)
      await world.engine.update(1)
      expect(world.Transform.has(entity)).toBe(false)
      expect(world.kept()).toEqual([])
    })
  })

  describe('and the scene writes to it again in the same tick', () => {
    beforeEach(async () => {
      world.engine.removeEntity(entity)
      world.Transform.create(entity)
      await world.engine.update(1)
    })

    it('should keep its timestamp', () => {
      expect(world.kept()).toEqual([{ entityId: entity, timestamp: 2 }])
    })
  })

  describe('and the renderer removed it', () => {
    beforeEach(async () => {
      world.remove(entity)
      await world.engine.update(1)
    })

    it('should keep nothing of it', () => {
      expect(world.Transform.has(entity)).toBe(false)
      expect(world.kept()).toEqual([])
    })
  })

  describe("and it is a player's, which left", () => {
    const player = EntityUtils.toEntityId(40, 3)
    let left: jest.Mock

    beforeEach(async () => {
      left = jest.fn()
      world.put(player, 5)
      await world.engine.update(1)
      world.Transform.onChange(player, left)
      world.remove(player)
      await world.engine.update(1)
    })

    it('should tell the scene', () => {
      expect(left).toHaveBeenCalledWith(undefined)
    })

    it('should keep its timestamp and take only a newer value, as its number is reserved', async () => {
      const deleted = world.kept().find(({ entityId }) => entityId === player)!
      expect(deleted.timestamp).toBeGreaterThanOrEqual(5)
      world.put(player, deleted.timestamp - 1)
      await world.engine.update(1)
      expect(world.Transform.has(player)).toBe(false)
      world.put(player, deleted.timestamp + 1)
      await world.engine.update(1)
      expect(world.Transform.has(player)).toBe(true)
    })
  })
})

describe('when an entity is removed and the renderer brought a native core', () => {
  let client: Client
  const stamped = () => client.ecs!.timestamps(client.Transform.componentId).map(([entity]) => entity)

  beforeEach(async () => {
    client = await createClient('A', true)
  })

  describe('and no peer knows of it', () => {
    let entity: Entity

    beforeEach(async () => {
      entity = client.engine.addEntity()
      client.Transform.create(entity)
      await client.engine.update(1)
      expect(stamped()).toContain(entity)
      client.engine.removeEntity(entity)
      await client.engine.update(1)
    })

    it('should have the core keep nothing of it', () => {
      expect(client.rendererMessages).toContainEqual(
        expect.objectContaining({ type: CrdtMessageType.DELETE_COMPONENT, entityId: entity, timestamp: 2 })
      )
      expect(stamped()).not.toContain(entity)
    })
  })

  describe('and peers know of it', () => {
    let entity: Entity

    beforeEach(async () => {
      entity = client.engine.addEntity()
      client.Transform.create(entity)
      client.sync.syncEntity(entity as any, [client.Transform.componentId])
      await settle(client)
      client.engine.removeEntity(entity)
      await client.engine.update(1)
    })

    it('should keep its timestamp, as its `NetworkEntity` is kept', () => {
      expect(client.NetworkEntity.has(entity)).toBe(true)
      expect(stamped()).toContain(entity)
    })
  })
})
