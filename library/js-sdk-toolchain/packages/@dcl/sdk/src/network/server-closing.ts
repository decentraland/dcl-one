import type { BinaryMessageBus } from './binary-message-bus'
import { CommsMessage, craftCommsMessage } from './binary-message-bus'

export type ServerClosing = Readonly<{
  reason: 'shutdown' | 'redeploy'
  /** Unix milliseconds on the local clock. Clients estimate from the remaining time at send. */
  deadlineMs: number
}>

export type ClosingSignal = { reason: string; deadlineMs: number }

// Keep this limit in sync with CLOSE_WINDOW in rendering/bevy-explorer/source/src/bin/headless.rs.
// Both the authoritative SDK and players reject longer notices.
const MAX_REMAINING_MS = 60_000

function isValid(notice: ClosingSignal, now: number): notice is ServerClosing {
  return (
    (notice.reason === 'shutdown' || notice.reason === 'redeploy') &&
    Number.isSafeInteger(notice.deadlineMs) &&
    notice.deadlineMs > now &&
    notice.deadlineMs - now <= MAX_REMAINING_MS
  )
}

type Listener = (notice: ServerClosing) => void

// Keep the absolute server deadline as the notice identity across retries.
function encode(notice: ServerClosing, now: number) {
  const bytes = new Uint8Array(13)
  bytes[0] = notice.reason === 'shutdown' ? 1 : 2
  const view = new DataView(bytes.buffer)
  view.setFloat64(1, notice.deadlineMs, true)
  view.setUint32(9, notice.deadlineMs - now, true)
  return bytes
}

export function createServerClosing(bus: ReturnType<typeof BinaryMessageBus>) {
  const listeners = new Set<Listener>()
  let current: ServerClosing | undefined
  // A late retry can have a newer send time than the replacement server.
  // Preserve recent identities across expiry, bounded per room.
  const accepted: string[] = []
  let lastSentAt = 0
  let pendingPublication = false
  let retries: number[] = []

  function active() {
    if (current && current.deadlineMs <= Date.now()) current = undefined
    return current
  }

  async function notify(listener: Listener, notice: ServerClosing) {
    try {
      await listener(notice)
    } catch (error) {
      console.error('onServerClosing listener failed', error)
    }
  }

  function publish(notice: ServerClosing) {
    const value = Object.freeze(notice)
    current = value
    for (const listener of Array.from(listeners)) void notify(listener, value)
  }

  return {
    onServerClosing(listener: Listener): () => void {
      listeners.add(listener)
      const notice = active()
      if (notice && !pendingPublication) void notify(listener, notice)
      return () => {
        listeners.delete(listener)
      }
    },
    broadcast<T>(signal: ClosingSignal, send: (message: Uint8Array) => Promise<T>) {
      const now = Date.now()
      if (!isValid(signal, now)) return
      if (signal.reason === current?.reason && signal.deadlineMs === current.deadlineMs) return
      const notice = { reason: signal.reason, deadlineMs: signal.deadlineMs }
      retries = [now + 1000, now + 5000]
      const result = send(craftCommsMessage(CommsMessage.SERVER_CLOSING, encode(notice, now)))
      current = notice
      pendingPublication = true
      return result
    },
    publishPending() {
      if (!pendingPublication) return
      pendingPublication = false
      const notice = active()
      if (notice) publish(notice)
    },
    retry() {
      if (!retries.length) return
      const now = Date.now()
      if (now < retries[0]) return
      // Coalesce missed retries after a long frame.
      retries = retries.filter((time) => time > now)
      const notice = active()
      if (notice) return craftCommsMessage(CommsMessage.SERVER_CLOSING, encode(notice, now))
    },
    receive(bytes: Uint8Array) {
      if ((bytes.length !== 13 && bytes.length !== 9) || (bytes[0] !== 1 && bytes[0] !== 2)) return
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const reason = bytes[0] === 1 ? 'shutdown' : 'redeploy'
      const deadlineMs = view.getFloat64(1, true)
      if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) return
      const identity = reason + ':' + deadlineMs
      if (accepted.includes(identity)) return
      const now = Date.now()
      // Older senders only supplied the absolute deadline and require synchronized clocks.
      const remaining = bytes.length === 13 ? view.getUint32(9, true) : deadlineMs - now
      if (remaining <= 0 || remaining > MAX_REMAINING_MS || remaining > deadlineMs) return
      const sentAt = deadlineMs - remaining
      // After expiry a replacement server in the same room may have a slower clock.
      if (active() && sentAt < lastSentAt) return
      lastSentAt = sentAt
      accepted.push(identity)
      if (accepted.length > 32) accepted.shift()
      publish({ reason, deadlineMs: now + remaining })
    },
    reply(sender: string) {
      const now = Date.now()
      const notice = active()
      if (notice) bus.emit(CommsMessage.SERVER_CLOSING, encode(notice, now), [sender])
    },
    reset() {
      pendingPublication = false
      accepted.length = 0
      lastSentAt = 0
      retries = []
      current = undefined
    }
  }
}
