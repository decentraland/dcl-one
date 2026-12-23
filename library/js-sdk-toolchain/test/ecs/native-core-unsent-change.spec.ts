import type { Entity } from '../../packages/@dcl/ecs/src'
import { CrdtMessageType, Engine } from '../../packages/@dcl/ecs/src'
import * as components from '../../packages/@dcl/ecs/src/components'
import { ReadWriteByteBuffer } from '../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import type { NativeCore } from '../../packages/@dcl/ecs/src/systems/crdt/types'

// With a native core the core has the timestamps and what was last sent, and is told through
// `resend` which values to send again whatever their bytes.
describe('when a value arrives for a component a native core writes', () => {
  const entity = 512 as Entity
  const sentAt = 5

  function setup() {
    const Transform = components.Transform(Engine())
    let dirty!: Set<number>
    let resend!: Set<number>
    Transform.__useNativeCore!({
      component(_id, _kind, _data, itsDirty, itsResend) {
        dirty = itsDirty
        resend = itsResend
        return true
      },
      timestamps: () => [
        [entity + 1, 1],
        [entity, sentAt]
      ],
      // the message wins
      receive: () => [1]
    } as Partial<NativeCore> as NativeCore)
    // the values so far have been sent
    Transform.create(entity + 1)
    Transform.create(entity)
    dirty.clear()

    function receive(timestamp: number) {
      const buffer = new ReadWriteByteBuffer()
      Transform.schema.serialize({ ...Transform.schema.create(), position: { x: 8, y: 0, z: 0 } }, buffer)
      Transform.updateFromCrdt({
        type: CrdtMessageType.PUT_COMPONENT,
        componentId: Transform.componentId,
        entityId: entity,
        timestamp,
        data: buffer.toBinary()
      })
      expect(Transform.get(entity).position.x).toBe(8)
    }
    return { Transform, resend, receive }
  }

  it('should have the core send it again when it won, with the same timestamp, over a change not sent yet', () => {
    const { Transform, resend, receive } = setup()
    Transform.getMutable(entity).position.x = 2
    receive(sentAt)
    expect(Array.from(resend)).toEqual([entity])
  })

  it('should not when it has a newer timestamp', () => {
    const { Transform, resend, receive } = setup()
    Transform.getMutable(entity).position.x = 2
    receive(sentAt + 1)
    expect(Array.from(resend)).toEqual([])
  })

  it('should not when only another entity has a change not sent yet', () => {
    const { Transform, resend, receive } = setup()
    Transform.getMutable((entity + 1) as Entity).position.x = 2
    receive(sentAt)
    expect(Array.from(resend)).toEqual([])
  })
})
