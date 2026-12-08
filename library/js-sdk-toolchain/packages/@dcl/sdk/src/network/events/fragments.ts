import { MAX_COMMS_MESSAGE_BYTES as MAX_SCENE_MESSAGE_BYTES } from '../binary-message-bus'

/** Largest encoded custom event sent as a single CUSTOM_EVENT message. */
export const MAX_WHOLE_EVENT_BYTES = MAX_SCENE_MESSAGE_BYTES - 1

// [u32 message id][u16 index][u16 count], little endian
const FRAGMENT_HEADER_BYTES = 8

/** Event bytes carried by each CUSTOM_EVENT_FRAGMENT message. */
export const FRAGMENT_DATA_BYTES = MAX_SCENE_MESSAGE_BYTES - 1 - FRAGMENT_HEADER_BYTES

/** Largest encoded custom event; anything bigger is refused when sent. */
export const MAX_CUSTOM_EVENT_BYTES = 128 * 1024

const MAX_FRAGMENTS = Math.ceil(MAX_CUSTOM_EVENT_BYTES / FRAGMENT_DATA_BYTES)

/**
 * Share of the engine's 512 sends per tick one event may take. Past the budget the engine drops
 * the whole tick's batch.
 */
export const MAX_MESSAGES_PER_EVENT = 256

/** Messages one encoded event takes for each recipient. */
export function messagesPerRecipient(byteLength: number): number {
  return byteLength <= MAX_WHOLE_EVENT_BYTES ? 1 : Math.ceil(byteLength / FRAGMENT_DATA_BYTES)
}

/**
 * Throws when an encoded event is larger than MAX_CUSTOM_EVENT_BYTES, or would take more than
 * MAX_MESSAGES_PER_EVENT messages for its recipients.
 */
export function assertCustomEventSize(eventType: string, byteLength: number, recipients: number = 1): void {
  if (byteLength > MAX_CUSTOM_EVENT_BYTES) {
    throw new Error(
      `Custom event '${eventType}' is ${byteLength} bytes encoded, larger than the ${MAX_CUSTOM_EVENT_BYTES}-byte limit`
    )
  }
  const perRecipient = messagesPerRecipient(byteLength)
  if (perRecipient * recipients > MAX_MESSAGES_PER_EVENT) {
    throw new Error(
      `Custom event '${eventType}' needs ${perRecipient} messages for each of ${recipients} recipients, more than the ${MAX_MESSAGES_PER_EVENT} one event may use`
    )
  }
}

/**
 * Splits an encoded event into fragment payloads that each fit in one scene message.
 */
export function splitEvent(event: Uint8Array, messageId: number): Uint8Array[] {
  const count = Math.ceil(event.byteLength / FRAGMENT_DATA_BYTES)
  const fragments: Uint8Array[] = []
  for (let index = 0; index < count; index++) {
    const data = event.subarray(index * FRAGMENT_DATA_BYTES, (index + 1) * FRAGMENT_DATA_BYTES)
    const fragment = new Uint8Array(FRAGMENT_HEADER_BYTES + data.byteLength)
    const view = new DataView(fragment.buffer)
    view.setUint32(0, messageId >>> 0, true)
    view.setUint16(4, index, true)
    view.setUint16(6, count, true)
    fragment.set(data, FRAGMENT_HEADER_BYTES)
    fragments.push(fragment)
  }
  return fragments
}

type PendingEvent = {
  key: string
  sender: string
  count: number
  received: number
  parts: (Uint8Array | undefined)[]
  startedAt: number
}

export type EventReassemblerOptions = {
  /** Partial events kept per sender; the oldest is dropped past it. */
  maxPendingPerSender?: number
  /** Partial events kept overall; the oldest is dropped past it. */
  maxPending?: number
  /** Milliseconds after which a partial event is dropped. */
  timeoutMs?: number
  now?: () => number
}

/**
 * Rebuilds events from CUSTOM_EVENT_FRAGMENT payloads. Fragments can be lost, so partial
 * events are bounded per sender and overall, and expire.
 */
export function createEventReassembler(options: EventReassemblerOptions = {}) {
  const maxPendingPerSender = options.maxPendingPerSender ?? 2
  const maxPending = options.maxPending ?? 32
  const timeoutMs = options.timeoutMs ?? 10_000
  const now = options.now ?? (() => Date.now())
  // Insertion order is age order.
  const pending = new Map<string, PendingEvent>()

  function dropExpired(at: number) {
    for (const entry of pending.values()) {
      if (at - entry.startedAt < timeoutMs) break
      pending.delete(entry.key)
    }
  }

  function dropOldest(sender?: string) {
    for (const entry of pending.values()) {
      if (sender === undefined || entry.sender === sender) {
        pending.delete(entry.key)
        return
      }
    }
  }

  function countFor(sender: string) {
    let count = 0
    for (const entry of pending.values()) if (entry.sender === sender) count++
    return count
  }

  /**
   * Adds one fragment; returns the whole event once its last fragment arrives.
   */
  function add(sender: string, fragment: Uint8Array): Uint8Array | undefined {
    if (fragment.byteLength <= FRAGMENT_HEADER_BYTES) return undefined
    const view = new DataView(fragment.buffer, fragment.byteOffset, fragment.byteLength)
    const messageId = view.getUint32(0, true)
    const index = view.getUint16(4, true)
    const count = view.getUint16(6, true)
    const data = fragment.subarray(FRAGMENT_HEADER_BYTES)
    // Only the last fragment may be short, so count bounds the event size.
    const validLength =
      index === count - 1 ? data.byteLength <= FRAGMENT_DATA_BYTES : data.byteLength === FRAGMENT_DATA_BYTES
    if (count < 2 || count > MAX_FRAGMENTS || index >= count || !validLength) return undefined

    const at = now()
    dropExpired(at)

    const key = `${sender}:${messageId}`
    let entry = pending.get(key)
    if (entry && entry.count !== count) {
      pending.delete(key)
      entry = undefined
    }
    if (!entry) {
      if (countFor(sender) >= maxPendingPerSender) dropOldest(sender)
      if (pending.size >= maxPending) dropOldest()
      entry = { key, sender, count, received: 0, parts: new Array(count), startedAt: at }
      pending.set(key, entry)
    }
    if (entry.parts[index]) return undefined
    entry.parts[index] = data
    entry.received++
    if (entry.received < count) return undefined

    pending.delete(key)
    let total = 0
    for (const part of entry.parts) total += part!.byteLength
    const event = new Uint8Array(total)
    let offset = 0
    for (const part of entry.parts) {
      event.set(part!, offset)
      offset += part!.byteLength
    }
    return event
  }

  return {
    add,
    /** Number of partial events held. */
    pendingCount: () => pending.size
  }
}
