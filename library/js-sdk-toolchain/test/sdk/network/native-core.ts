import type { Entity } from '../../../packages/@dcl/ecs/src'
import { CrdtMessageType } from '../../../packages/@dcl/ecs/src'
import { TransformSchema } from '../../../packages/@dcl/ecs/src/components/manual/Transform'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { DeleteComponent } from '../../../packages/@dcl/ecs/src/serialization/crdt/deleteComponent'
import { DeleteEntity } from '../../../packages/@dcl/ecs/src/serialization/crdt/deleteEntity'
import { readMessage } from '../../../packages/@dcl/ecs/src/serialization/crdt/message'
import { PutComponentOperation } from '../../../packages/@dcl/ecs/src/serialization/crdt/putComponent'
import type { NativeCore } from '../../../packages/@dcl/ecs/src/systems/crdt/types'
import { dataCompare } from '../../../packages/@dcl/ecs/src/systems/crdt/utils'

/**
 * A stand-in for a host's native core that takes `Transform` alone: it has the timestamps and
 * what was last sent, and writes the values of the entities peers are not told of itself. It
 * also deals with the renderer's replies for those (`receiving`), as `receive.rs` of
 * `scene-runtime/js-guest` does: for an entity it was told is in use and that has neither of the
 * components that make it one peers know of, which `isShared` says.
 */
export function createNativeCore(
  sendToRenderer: (data: Uint8Array) => Promise<Uint8Array[]>,
  isShared: (entity: Entity) => boolean
): NativeCore {
  let data!: Map<number, unknown>
  let dirty!: Set<number>
  let resend!: Set<number>
  const timestamps = new Map<number, number>()
  const sent = new Map<number, Uint8Array>()
  const componentId = 1
  // the renderer's replies, and how many messages the SDK has in a queue of its own
  const queue: (Uint8Array | number)[] = []
  const used = new Set<number>()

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

  function receive(entity: number, timestamp: number, theirs?: Uint8Array): [number, number?, Uint8Array?] {
    const current = timestamps.get(entity)
    const ours = bytes(entity)
    const order = current === undefined ? -1 : current - timestamp || dataCompare(ours ?? null, theirs ?? null)
    if (order === 0) return [0]
    if (order > 0) return [2, current, ours]
    timestamps.set(entity, timestamp)
    if (theirs) sent.set(entity, theirs.slice())
    else sent.delete(entity)
    return [1]
  }

  function next(alone: boolean): number | Uint8Array | undefined {
    for (let first = queue.shift(); first !== undefined; first = queue.shift()) {
      if (typeof first === 'number') return first
      const buffer = new ReadWriteByteBuffer(first)
      const message = readMessage(buffer)
      if (!message) continue
      const length = buffer.currentReadOffset()
      queue.unshift(first.subarray(length))
      const { type, entityId } = message
      const isPut = type === CrdtMessageType.PUT_COMPONENT
      const isCommon =
        (isPut || type === CrdtMessageType.DELETE_COMPONENT) &&
        message.componentId === componentId &&
        alone &&
        used.has(entityId) &&
        !isShared(entityId)
      if (!isCommon) return first.slice(0, length)
      if (receive(entityId, message.timestamp, isPut ? message.data : undefined)[0] !== 1) continue
      if (isPut) data.set(entityId, TransformSchema.deserialize(new ReadWriteByteBuffer(message.data)))
      else data.delete(entityId)
    }
    return undefined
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
    receive: (_id, _put, entity, timestamp, theirs) => receive(entity, timestamp, theirs),
    timestamps: () => Array.from(timestamps),
    notify() {},
    forget(entities) {
      for (const entity of entities) {
        if (data.has(entity) || dirty.has(entity)) continue
        timestamps.delete(entity)
        sent.delete(entity)
      }
    },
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
        queue.push(...replies)
        return new Uint8Array()
      })
      return { received, written: [] }
    },
    bytes: (_id, entity) => bytes(entity),
    differs: (_id, entity, theirs) => dataCompare(bytes(entity) ?? null, theirs) !== 0,
    receiving: {
      start() {},
      decoder() {},
      mark: (count) => void queue.push(count),
      used: (entity) => void used.add(entity),
      removed: (entity) => void used.delete(entity),
      next
    }
  }
}
