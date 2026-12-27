import * as components from '../../packages/@dcl/ecs/src/components'
import { TRANSFORM_LENGTH } from '../../packages/@dcl/ecs/src/components/manual/Transform'
import type { Entity } from '../../packages/@dcl/ecs/src/engine'
import { Engine } from '../../packages/@dcl/ecs/src/engine'
import type { LastWriteWinElementSetComponentDefinition } from '../../packages/@dcl/ecs/src/engine/component'
import { Schemas } from '../../packages/@dcl/ecs/src/schemas'
import { Quaternion, Vector3 } from '../../packages/@dcl/sdk/src/math'

import { ReadWriteByteBuffer } from '../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import type { PutComponentMessageBody } from '../../packages/@dcl/ecs/src/serialization/crdt/types'
import { CrdtMessageType, CRDT_MESSAGE_HEADER_LENGTH } from '../../packages/@dcl/ecs/src/serialization/crdt/types'

import {
  CrdtMessageProtocol,
  DeleteComponent,
  PutComponentOperation,
  AppendValueOperation
} from '../../packages/@dcl/ecs/src/serialization/crdt'
import { DeleteEntity } from '../../packages/@dcl/ecs/src/serialization/crdt/deleteEntity'
import { readMessage } from '../../packages/@dcl/ecs/src/serialization/crdt/message'
import type { Transport } from '../../packages/@dcl/ecs/src/systems/crdt/types'

describe('Component operation tests', () => {
  it('validate corrupt message', () => {
    const buf = new ReadWriteByteBuffer(
      new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]),
      0
    )

    expect(CrdtMessageProtocol.validate(buf)).toBe(false)
    expect(DeleteComponent.read(buf)).toBe(null)
    expect(PutComponentOperation.read(buf)).toBe(null)
    expect(DeleteEntity.read(buf)).toBe(null)
    expect(CrdtMessageProtocol.consumeMessage(buf)).toBe(false)
  })

  it('serialize and process two PutComenentOperation message', () => {
    const newEngine = Engine()
    const Transform = components.Transform(newEngine)
    const entityA = newEngine.addEntity()

    Transform.create(entityA, {
      position: Vector3.create(1, 1, 1),
      scale: Vector3.create(1, 1, 1),
      rotation: Quaternion.create(1, 1, 1, 1),
      parent: 0 as Entity
    })

    const bb = new ReadWriteByteBuffer()

    // Avoid creating messages if there is no transport that will handle it
    const [message] = Transform.getCrdtUpdates() as [PutComponentMessageBody]
    PutComponentOperation.write(message.entityId, message.timestamp, message.componentId, (message as any).data, bb)

    Transform.getMutable(entityA).position.x = 31.3

    PutComponentOperation.write(message.entityId, message.timestamp, message.componentId, (message as any).data, bb)

    while (CrdtMessageProtocol.validate(bb)) {
      const msgOne = readMessage(bb)!
      expect(msgOne.length).toBe(
        TRANSFORM_LENGTH + PutComponentOperation.MESSAGE_HEADER_LENGTH + CRDT_MESSAGE_HEADER_LENGTH
      )
      expect(msgOne.type).toBe(CrdtMessageType.PUT_COMPONENT)
      Transform.updateFromCrdt(msgOne)
    }
  })

  it('should return null if it has an invalid header', () => {
    const buf = new ReadWriteByteBuffer()
    expect(readMessage(buf)).toBe(null)
    expect(DeleteEntity.read(buf)).toBe(null)

    buf.writeUint32(4567)
    buf.writeUint32(1)
    expect(CrdtMessageProtocol.getHeader(buf)).toBe(null)
  })

  it('appendValue works', () => {
    const buf = new ReadWriteByteBuffer()
    AppendValueOperation.write(1 as Entity, 0, 1, Uint8Array.of(1, 2, 3), buf)
    const msg = readMessage(buf)

    expect(msg).toEqual({
      componentId: 1,
      data: Uint8Array.of(1, 2, 3),
      entityId: 1,
      length: 27,
      timestamp: 0,
      type: 4
    })
  })

  it('should fail null if it has an invalid type', () => {
    const buf = new ReadWriteByteBuffer()

    function writeSomeInvalidMessage() {
      buf.writeUint32(8)
      buf.writeUint32(213)
    }

    writeSomeInvalidMessage()
    expect(() => {
      PutComponentOperation.read(buf)
    }).toThrow()

    writeSomeInvalidMessage()
    expect(() => {
      DeleteEntity.read(buf)
    }).toThrow()

    writeSomeInvalidMessage()
    expect(() => {
      DeleteComponent.read(buf)
    }).toThrow()

    writeSomeInvalidMessage()
    expect(() => {
      DeleteComponent.read(buf)
    }).toThrow()

    writeSomeInvalidMessage()
    expect(readMessage(buf)).toBeNull()

    // the header has to be read
    expect(CrdtMessageProtocol.readHeader(buf)).not.toBeNull()

    buf.writeUint32(12)
    buf.writeUint32(213)
    buf.writeUint32(22)
    expect(buf.remainingBytes()).toBe(12)
    expect(CrdtMessageProtocol.consumeMessage(buf)).toBe(true)
    expect(buf.remainingBytes()).toBe(0)
  })
})

describe('when a record declares a length below its own header', () => {
  // length < CRDT_MESSAGE_HEADER_LENGTH (8): the record cannot hold its own header. The reader
  // advances by the declared length, so a zero-length record would leave the offset unchanged
  // and the surrounding read loop would never terminate.
  const malformed = (declaredLength: number) =>
    new ReadWriteByteBuffer(
      // declared length, an unknown type, then padding so the buffer outlives one record
      new Uint8Array([declaredLength, 0, 0, 0, 99, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      0
    )

  it('and the length is zero, should reject it rather than loop', () => {
    const buf = malformed(0)
    expect(CrdtMessageProtocol.validate(buf)).toBe(false)
    expect(CrdtMessageProtocol.getHeader(buf)).toBe(null)
    expect(CrdtMessageProtocol.consumeMessage(buf)).toBe(false)
    expect(readMessage(buf)).toBe(null)
  })

  it('and the length is non-zero but below the header, should reject it', () => {
    for (const declaredLength of [1, 4, 7]) {
      const buf = malformed(declaredLength)
      expect(CrdtMessageProtocol.validate(buf)).toBe(false)
      expect(CrdtMessageProtocol.getHeader(buf)).toBe(null)
    }
  })
})

describe.each([
  { made: 'this SDK', builtWith: undefined },
  { made: 'the SDK for an authoritative server', builtWith: { authoritativePuts: true } }
])('when an engine for $made receives a record of no length between two valid ones', ({ builtWith }) => {
  let Component: LastWriteWinElementSetComponentDefinition<{ n: number }>
  let before: Entity
  let after: Entity

  beforeEach(async () => {
    const schema = Schemas.Map({ n: Schemas.Int })
    const engine = Engine(undefined, builtWith)
    const transport: Transport = { filter: () => false, send: async () => {} }
    engine.addTransport(transport)
    Component = engine.defineComponentFromSchema('test::malformed-record', schema)
    before = engine.addEntity()
    after = engine.addEntity()

    const value = new ReadWriteByteBuffer()
    schema.serialize({ n: 7 }, value)
    const chunk = new ReadWriteByteBuffer()
    PutComponentOperation.write(before, 1, Component.componentId, value.toBinary(), chunk)
    chunk.writeUint32(0)
    chunk.writeUint32(99)
    PutComponentOperation.write(after, 1, Component.componentId, value.toBinary(), chunk)

    // a reader that stays on the record fails here, where it would otherwise never return
    const getHeader = CrdtMessageProtocol.getHeader
    let reads = 0
    jest.spyOn(CrdtMessageProtocol, 'getHeader').mockImplementation((buf) => {
      if (++reads > 10) throw new Error('the reader stays on the malformed record')
      return getHeader(buf)
    })

    transport.onmessage!(chunk.toBinary())
    await engine.update(1)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('should apply the record before it', () => {
    expect(Component.getOrNull(before)).toStrictEqual({ n: 7 })
  })

  it('should ignore the rest of the chunk', () => {
    expect(Component.getOrNull(after)).toBeNull()
  })
})
