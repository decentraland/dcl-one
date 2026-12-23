import type { Entity } from '../../../packages/@dcl/ecs/src'
import { CrdtMessageType } from '../../../packages/@dcl/ecs/src'
import { TransformSchema } from '../../../packages/@dcl/ecs/src/components/manual/Transform'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { DeleteComponent } from '../../../packages/@dcl/ecs/src/serialization/crdt/deleteComponent'
import { DeleteEntity } from '../../../packages/@dcl/ecs/src/serialization/crdt/deleteEntity'
import { PutComponentOperation } from '../../../packages/@dcl/ecs/src/serialization/crdt/putComponent'
import type { NativeCore } from '../../../packages/@dcl/ecs/src/systems/crdt/types'
import { dataCompare } from '../../../packages/@dcl/ecs/src/systems/crdt/utils'

/**
 * A stand-in for a host's native core that takes `Transform` alone: it has the timestamps and
 * what was last sent, and writes the values of the entities peers are not told of itself. The
 * renderer's replies it leaves to the SDK, as a core does those for entities peers know of.
 */
export function createNativeCore(sendToRenderer: (data: Uint8Array) => Promise<Uint8Array[]>): NativeCore {
  let data!: Map<number, unknown>
  let dirty!: Set<number>
  let resend!: Set<number>
  const timestamps = new Map<number, number>()
  const sent = new Map<number, Uint8Array>()
  const componentId = 1

  function bytes(entity: number): Uint8Array | undefined {
    if (!data.has(entity)) return undefined
    const buffer = new ReadWriteByteBuffer()
    TransformSchema.serialize(data.get(entity) as any, buffer)
    return buffer.toCopiedBinary()
  }

  function updates(only?: Set<number>): any[] {
    const messages: any[] = []
    for (const entity of Array.from(dirty)) {
      if (only && !only.has(entity)) continue
      dirty.delete(entity)
      const now = bytes(entity)
      const again = resend.delete(entity)
      if (now && !again && sent.has(entity) && dataCompare(now, sent.get(entity)!) === 0) continue
      const timestamp = (timestamps.get(entity) ?? 0) + 1
      timestamps.set(entity, timestamp)
      if (now) sent.set(entity, now)
      else sent.delete(entity)
      const type = now ? CrdtMessageType.PUT_COMPONENT : CrdtMessageType.DELETE_COMPONENT
      messages.push({ type, componentId, entityId: entity, timestamp, data: now })
    }
    return messages
  }

  return {
    component(_id, kind, itsData, itsDirty, itsResend) {
      if (kind !== 'transform') return false
      data = itsData
      dirty = itsDirty
      resend = itsResend
      return true
    },
    updates: (_id, only) => updates(only),
    receive(_id, _put, entity, timestamp, theirs) {
      const current = timestamps.get(entity)
      const ours = bytes(entity)
      const order = current === undefined ? -1 : current - timestamp || dataCompare(ours ?? null, theirs ?? null)
      if (order === 0) return [0]
      if (order > 0) return [2, current, ours]
      timestamps.set(entity, timestamp)
      if (theirs) sent.set(entity, theirs.slice())
      else sent.delete(entity)
      return [1]
    },
    timestamps: () => Array.from(timestamps),
    notify() {},
    flush(deleted, extra) {
      const buffer = new ReadWriteByteBuffer()
      for (const { type, entityId, timestamp, data } of updates()) {
        if (type === CrdtMessageType.PUT_COMPONENT) {
          PutComponentOperation.write(entityId, timestamp, componentId, data, buffer)
        } else {
          DeleteComponent.write(entityId, componentId, timestamp, buffer)
        }
      }
      buffer.writeBuffer(extra, false)
      for (const entity of deleted) DeleteEntity.write(entity as Entity, buffer)
      const received = sendToRenderer(buffer.toCopiedBinary()).then((replies) => {
        const all = new ReadWriteByteBuffer()
        for (const reply of replies) all.writeBuffer(reply, false)
        return all.toCopiedBinary()
      })
      return { received, written: [] }
    },
    bytes: (_id, entity) => bytes(entity),
    differs: (_id, entity, theirs) => dataCompare(bytes(entity) ?? null, theirs) !== 0
  }
}
