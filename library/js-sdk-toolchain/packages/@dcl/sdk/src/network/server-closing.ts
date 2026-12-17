import type { BinaryMessageBus } from './binary-message-bus'
import { CommsMessage, craftCommsMessage } from './binary-message-bus'

export type ServerClosing = Readonly<{
  reason: 'shutdown' | 'redeploy'
  /** Absolute UTC deadline in milliseconds since the Unix epoch. */
  deadlineMs: number
}>

export type ClosingSignal = { reason: string; deadlineMs: number }

function isValid(notice: ClosingSignal): notice is ServerClosing {
  return (
    (notice.reason === 'shutdown' || notice.reason === 'redeploy') &&
    Number.isSafeInteger(notice.deadlineMs) &&
    notice.deadlineMs > Date.now()
  )
}

type Listener = (notice: ServerClosing) => void

// One reason byte followed by the Unix deadline as a little-endian double.
function encode(notice: ServerClosing) {
  const bytes = new Uint8Array(9)
  bytes[0] = notice.reason === 'shutdown' ? 1 : 2
  new DataView(bytes.buffer).setFloat64(1, notice.deadlineMs, true)
  return bytes
}

export function createServerClosing(bus: ReturnType<typeof BinaryMessageBus>) {
  const listeners = new Set<Listener>()
  let current: ServerClosing | undefined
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

  function isNew(notice: ClosingSignal): notice is ServerClosing {
    return isValid(notice) && (notice.reason !== current?.reason || notice.deadlineMs !== current.deadlineMs)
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
      if (!isNew(signal)) return
      const notice = { reason: signal.reason, deadlineMs: signal.deadlineMs }
      const now = Date.now()
      retries = [now + 1000, now + 5000]
      const result = send(craftCommsMessage(CommsMessage.SERVER_CLOSING, encode(notice)))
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
      if (notice) return craftCommsMessage(CommsMessage.SERVER_CLOSING, encode(notice))
    },
    receive(bytes: Uint8Array) {
      if (bytes.length !== 9 || (bytes[0] !== 1 && bytes[0] !== 2)) return
      const deadlineMs = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(1, true)
      const notice = { reason: bytes[0] === 1 ? 'shutdown' : 'redeploy', deadlineMs }
      if (isNew(notice)) publish(notice)
    },
    reply(sender: string) {
      const notice = active()
      if (notice) bus.emit(CommsMessage.SERVER_CLOSING, encode(notice), [sender])
    },
    reset() {
      pendingPublication = false
      retries = []
      current = undefined
    }
  }
}
