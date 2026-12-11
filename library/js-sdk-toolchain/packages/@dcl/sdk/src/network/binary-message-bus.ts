import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer'

export enum CommsMessage {
  CRDT = 7,
  REQ_CRDT_STATE = 8,
  RES_CRDT_STATE = 9,
  CRDT_SERVER = 4,
  CRDT_AUTHORITATIVE = 5,
  CUSTOM_EVENT = 6,
  // One piece of a custom event too large for a single message
  CUSTOM_EVENT_FRAGMENT = 10
}

// The engine's MAX_BINARY_MESSAGE_BYTES, type byte included: a 13 KiB receive buffer less a
// length byte and a 42-byte sender address
// Keep in sync with MAX_BINARY_MESSAGE_BYTES in rendering/bevy-explorer/source/crates/dcl_types/src/lib.rs
export const MAX_BINARY_MESSAGE_BYTES = 13 * 1024 - 1 - 42

/**
 * Binary sends passed to the engine in one tick. The engine allows 512 per tick, shared with
 * string sends and topic publishes, which must stay within the other 64. Past 512, older engines
 * fail the call and lose the rest of the tick's sends; newer ones drop and count each extra send.
 */
export const MAX_BINARY_SENDS_PER_TICK = 448

export type PeerMessages = { data: Uint8Array[]; address: string[] }

/** Engine sends a batch takes: one per message for each address, or one when broadcast. */
export function sendCost(batch: PeerMessages[]): number {
  return batch.reduce((total, { data, address }) => total + data.length * Math.max(1, address.length), 0)
}

/**
 * Removes from `queue`, in order, what fits `budget` engine sends: one per message for each
 * address, or one per message when broadcast. An entry with too many addresses is split.
 */
export function takeSendBatch(queue: PeerMessages[], budget: number = MAX_BINARY_SENDS_PER_TICK): PeerMessages[] {
  const batch: PeerMessages[] = []
  let left = budget
  while (queue.length > 0 && left > 0) {
    const entry = queue[0]
    const perAddress = entry.data.length
    const cost = sendCost([entry])
    if (cost <= left) {
      batch.push(entry)
      queue.shift()
      left -= cost
      continue
    }
    const addresses = perAddress > 0 ? Math.floor(left / perAddress) : 0
    if (entry.address.length > 1 && addresses > 0) {
      batch.push({ data: entry.data, address: entry.address.slice(0, addresses) })
      queue[0] = { data: entry.data, address: entry.address.slice(addresses) }
    }
    break
  }
  return batch
}

export function BinaryMessageBus<T extends CommsMessage>(
  send: (message: Uint8Array, toPeerAddress?: string[]) => void
) {
  const mapping: Map<T, (value: Uint8Array, sender: string) => void> = new Map()
  return {
    on: <K extends T>(message: K, callback: (value: Uint8Array, sender: string) => void) => {
      mapping.set(message, callback)
    },
    emit: <K extends T>(message: K, value: Uint8Array, toPeerAddress?: string[]) => {
      // The engine would not deliver it: older engines also fail the rest of its batch, newer ones drop and count only it.
      if (value.byteLength + 1 > MAX_BINARY_MESSAGE_BYTES) {
        console.error(
          `Comms message type ${message} is ${value.byteLength + 1} bytes, over the ${MAX_BINARY_MESSAGE_BYTES}-byte limit; dropped`
        )
        return
      }
      send(craftCommsMessage<T>(message, value), toPeerAddress)
    },
    __processMessages: (messages: Uint8Array[]) => {
      for (const message of messages) {
        const commsMsg = decodeCommsMessage<T>(message)
        if (!commsMsg) {
          continue
        }
        const { sender, messageType, data } = commsMsg
        const fn = mapping.get(messageType)
        if (fn) fn(data, sender)
      }
    }
  }
}

export function craftCommsMessage<T extends CommsMessage>(messageType: T, payload: Uint8Array): Uint8Array {
  const msg = new Uint8Array(payload.byteLength + 1)
  msg.set([messageType])
  msg.set(payload, 1)
  return msg
}

export function decodeCommsMessage<T extends CommsMessage>(
  data: Uint8Array
): { sender: string; messageType: T; data: Uint8Array } | undefined {
  try {
    let offset = 0
    const r = new Uint8Array(data)
    const view = new DataView(r.buffer)
    const senderLength = view.getUint8(offset)
    offset += 1
    const sender = decodeString(data.subarray(1, senderLength + 1))
    offset += senderLength
    const messageType = view.getUint8(offset) as T
    offset += 1
    const message = r.subarray(offset)

    return {
      sender,
      messageType,
      data: message
    }
  } catch (e) {
    console.error('Invalid Comms message', e)
  }
}

export function decodeString(data: Uint8Array): string {
  const buffer = new ReadWriteByteBuffer()
  buffer.writeBuffer(data, true)
  return buffer.readUtf8String()
}

export function encodeString(s: string): Uint8Array {
  const buffer = new ReadWriteByteBuffer()
  buffer.writeUtf8String(s)
  return buffer.readBuffer()
}
