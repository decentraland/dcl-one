import type { CrdtMessage, Entity } from '../../../packages/@dcl/ecs/src'
import { CrdtMessageType, Engine } from '../../../packages/@dcl/ecs/src'
import * as components from '../../../packages/@dcl/ecs/src/components'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { PutComponentOperation } from '../../../packages/@dcl/ecs/src/serialization/crdt/putComponent'
import { readMessage } from '../../../packages/@dcl/ecs/src/serialization/crdt/message'
import { TransformSchema } from '../../../packages/@dcl/ecs/src/components/manual/Transform'
import { dataCompare } from '../../../packages/@dcl/ecs/src/systems/crdt/utils'
import { addSyncTransport } from '../../../packages/@dcl/sdk/network/message-bus-sync'
import { CommsMessage, encodeString } from '../../../packages/@dcl/sdk/network/binary-message-bus'
import { createRendererTransport } from '../../../packages/@dcl/sdk/internal/transports/rendererTransport'
import { createNativeCore } from './native-core'

/**
 * One player's scene: an engine with the renderer's and the network's transports, both simulated.
 * What it sends to peers waits in `outbox` until `deliver` is called, so a test chooses which
 * messages cross each other. With `withNativeCore`, the renderer's transport brings a core.
 */
export async function createClient(userId: string, withNativeCore: boolean = false) {
  const engine = Engine()
  const Transform = components.Transform(engine)
  const NetworkEntity = components.NetworkEntity(engine)
  const NetworkParent = components.NetworkParent(engine)
  const SyncComponents = components.SyncComponents(engine)
  const EngineInfo = components.EngineInfo(engine)

  const outbox: Uint8Array[] = []
  const inbox: Uint8Array[] = []
  // every message the renderer was sent, and the x position and the parent of each entity it has
  // drawn, by the Explorer's rules: the newer timestamp wins and between equals the greater
  // bytes, and a child of a removed entity is the scene's root's from then on
  const rendererMessages: CrdtMessage[] = []
  const drawn = new Map<Entity, number>()
  const parents = new Map<Entity, Entity>()
  const kept = new Map<Entity, { timestamp: number; data: Uint8Array }>()
  const dead = new Set<Entity>()
  // those it draws nothing of, as their scale is zero
  const flat = new Set<Entity>()
  // what the renderer answers the scene's next send with, whatever that has in it
  const replies: Uint8Array[] = []

  const engineApi = {
    crdtSendToRenderer: async ({ data }: { data: Uint8Array }) => {
      const buffer = new ReadWriteByteBuffer(data)
      let message: CrdtMessage | null
      while ((message = readMessage(buffer))) {
        rendererMessages.push(message)
        if (message.type === CrdtMessageType.DELETE_ENTITY) {
          drawn.delete(message.entityId)
          dead.add(message.entityId)
          for (const [child, parent] of parents) if (parent === message.entityId) parents.delete(child)
        } else if ('componentId' in message && message.componentId === Transform.componentId) {
          if (message.type === CrdtMessageType.PUT_COMPONENT) {
            const { entityId, timestamp } = message
            const last = kept.get(entityId)
            if (last && (last.timestamp - timestamp || dataCompare(last.data, message.data)) >= 0) continue
            kept.set(entityId, { timestamp, data: message.data.slice() })
            const value = TransformSchema.deserialize(new ReadWriteByteBuffer(message.data))
            drawn.set(entityId, value.position.x)
            if (value.scale.x === 0) flat.add(entityId)
            else flat.delete(entityId)
            if (value.parent && !dead.has(value.parent)) parents.set(entityId, value.parent)
            else parents.delete(entityId)
          } else {
            drawn.delete(message.entityId)
          }
        }
      }
      return { data: replies.splice(0, replies.length) }
    }
  }
  const ecs = withNativeCore
    ? createNativeCore(
        async (data) => (await engineApi.crdtSendToRenderer({ data })).data,
        (entity) => NetworkEntity.has(entity) || SyncComponents.has(entity)
      )
    : undefined
  engine.addTransport(createRendererTransport({ ...engineApi, ecs }))
  const sync = addSyncTransport(
    engine as any,
    async ({ peerData }) => {
      for (const { data } of peerData) outbox.push(...data.map(($) => $.slice()))
      return { data: inbox.splice(0, inbox.length) }
    },
    async () => ({ data: { userId, version: 1, displayName: userId, hasConnectedWeb3: true, avatar: undefined } })
  )

  EngineInfo.create(engine.RootEntity, { tickNumber: 1, frameNumber: 1, totalRuntime: 1, sceneHidden: false } as any)
  // the first ticks set the transport up, and send nothing of the scene's
  for (let i = 0; i < 3; i++) await engine.update(1)
  outbox.length = 0

  /** Has the renderer move the entity by itself, as a tween does. The scene hears of it in its next tick. */
  function rendererMoves(entity: Entity, x: number) {
    const last = kept.get(entity)!
    const value = TransformSchema.deserialize(new ReadWriteByteBuffer(last.data))
    const written = new ReadWriteByteBuffer()
    // (the parent is the one it has drawn)
    const parent = parents.get(entity) ?? (0 as Entity)
    TransformSchema.serialize({ ...value, position: { ...value.position, x }, parent }, written)
    const data = written.toCopiedBinary()
    const timestamp = last.timestamp + 1
    kept.set(entity, { timestamp, data })
    drawn.set(entity, x)
    const reply = new ReadWriteByteBuffer()
    PutComponentOperation.write(entity, timestamp, Transform.componentId, data, reply)
    replies.push(reply.toCopiedBinary())
  }

  /** Where the player sees the entity: its x and that of everything it is attached to. */
  function seenAt(entity: Entity): number {
    const parent = parents.get(entity)
    return (drawn.get(entity) ?? 0) + (parent === undefined ? 0 : seenAt(parent))
  }

  /** Whether the entity, or anything it is attached to, has no size. */
  function isHidden(entity: Entity): boolean {
    const parent = parents.get(entity)
    return flat.has(entity) || (parent !== undefined && isHidden(parent))
  }

  return {
    userId,
    engine,
    ecs,
    Transform,
    NetworkEntity,
    NetworkParent,
    SyncComponents,
    sync,
    outbox,
    inbox,
    rendererMessages,
    drawn,
    parents,
    seenAt,
    isHidden,
    rendererMoves
  }
}

export type Client = Awaited<ReturnType<typeof createClient>>

/** Hands `packets` of `from`'s to each of `to`, whose engines read them at the end of their next tick. */
export function hand(packets: Uint8Array[], from: Client, ...to: Client[]) {
  const sender = encodeString(from.userId)
  for (const data of packets) {
    const message = new Uint8Array(1 + sender.byteLength + data.byteLength)
    message[0] = sender.byteLength
    message.set(sender, 1)
    message.set(data, 1 + sender.byteLength)
    for (const client of to) client.inbox.push(message)
  }
}

/** Hands everything `from` has sent to each of `to`. */
export function deliver(from: Client, ...to: Client[]) {
  hand(from.outbox.splice(0, from.outbox.length), from, ...to)
}

/** The packets with one CRDT message in each, as when a tick's messages do not arrive together. */
export function oneByOne(packets: Uint8Array[]): Uint8Array[] {
  const single: Uint8Array[] = []
  for (const packet of packets) {
    expect(packet[0]).toBe(CommsMessage.CRDT)
    const buffer = new ReadWriteByteBuffer(packet.subarray(1))
    for (let from = 0; readMessage(buffer); from = buffer.currentReadOffset()) {
      single.push(Uint8Array.of(CommsMessage.CRDT, ...packet.subarray(1 + from, 1 + buffer.currentReadOffset())))
    }
  }
  return single
}

/** Ticks the clients, delivering everything, until none has anything left to say. */
export async function settle(...clients: Client[]) {
  for (let i = 0; i < 8; i++) {
    for (const client of clients) await client.engine.update(1)
    for (const client of clients) deliver(client, ...clients.filter((other) => other !== client))
  }
}
