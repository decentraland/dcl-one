import type { CrdtMessage, Entity } from '../../../packages/@dcl/ecs/src'
import { CrdtMessageType, Engine } from '../../../packages/@dcl/ecs/src'
import * as components from '../../../packages/@dcl/ecs/src/components'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { readMessage } from '../../../packages/@dcl/ecs/src/serialization/crdt/message'
import { TransformSchema } from '../../../packages/@dcl/ecs/src/components/manual/Transform'
import { addSyncTransport } from '../../../packages/@dcl/sdk/network/message-bus-sync'
import { encodeString } from '../../../packages/@dcl/sdk/network/binary-message-bus'
import { createRendererTransport } from '../../../packages/@dcl/sdk/internal/transports/rendererTransport'

/**
 * One player's scene: an engine with the renderer's and the network's transports, both simulated.
 * What it sends to peers waits in `outbox` until `deliver` is called, so a test chooses which
 * messages cross each other.
 */
export async function createClient(userId: string) {
  const engine = Engine()
  const Transform = components.Transform(engine)
  components.NetworkEntity(engine)
  components.NetworkParent(engine)
  components.SyncComponents(engine)
  const EngineInfo = components.EngineInfo(engine)

  const outbox: Uint8Array[] = []
  const inbox: Uint8Array[] = []
  // every message the renderer was sent, and the x position of each entity it has drawn
  const rendererMessages: CrdtMessage[] = []
  const drawn = new Map<Entity, number>()

  engine.addTransport(
    createRendererTransport({
      crdtSendToRenderer: async ({ data }) => {
        const buffer = new ReadWriteByteBuffer(data)
        let message: CrdtMessage | null
        while ((message = readMessage(buffer))) {
          rendererMessages.push(message)
          if (message.type === CrdtMessageType.DELETE_ENTITY) {
            drawn.delete(message.entityId)
          } else if ('componentId' in message && message.componentId === Transform.componentId) {
            if (message.type === CrdtMessageType.PUT_COMPONENT) {
              const value = TransformSchema.deserialize(new ReadWriteByteBuffer(message.data))
              drawn.set(message.entityId, value.position.x)
            } else {
              drawn.delete(message.entityId)
            }
          }
        }
        return { data: [] }
      }
    })
  )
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

  return { userId, engine, Transform, sync, outbox, inbox, rendererMessages, drawn }
}

export type Client = Awaited<ReturnType<typeof createClient>>

/** Hands every message `from` has sent to `to`, whose engine reads it at the end of its next tick. */
export function deliver(from: Client, to: Client) {
  const sender = encodeString(from.userId)
  for (const data of from.outbox.splice(0, from.outbox.length)) {
    const message = new Uint8Array(1 + sender.byteLength + data.byteLength)
    message[0] = sender.byteLength
    message.set(sender, 1)
    message.set(data, 1 + sender.byteLength)
    to.inbox.push(message)
  }
}

/** Ticks both clients, delivering everything, until neither has anything left to say. */
export async function settle(a: Client, b: Client) {
  for (let i = 0; i < 8; i++) {
    await a.engine.update(1)
    await b.engine.update(1)
    deliver(a, b)
    deliver(b, a)
  }
}
