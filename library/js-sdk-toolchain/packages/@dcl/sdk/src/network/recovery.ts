import { CommsMessage } from './binary-message-bus'

// IDs correlate replies. Only the transport's authenticated server identity grants authority.
const randomId = () => Math.floor(Math.random() * 0xffffffff) + 1
const maxChunks = 512
const maxBytes = 8 * 1024 * 1024
const stamp = 0x52454331

function frame(fields: number[], data = new Uint8Array(0) as Uint8Array) {
  const bytes = new Uint8Array(fields.length * 4 + data.length)
  const view = new DataView(bytes.buffer)
  fields.forEach((value, i) => view.setUint32(i * 4, value, true))
  bytes.set(data, fields.length * 4)
  return bytes
}

function field(bytes: Uint8Array, offset = 0) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(offset, true)
}

export function createPublisher() {
  const instance = randomId()
  let revision = 0
  return {
    heartbeat: () => frame([instance, revision]),
    // An unknown CRDT record is skipped by older receivers. Targeted corrections
    // don't advance the broadcast sequence seen by the other players.
    tag(message: Uint8Array) {
      if (message[0] !== CommsMessage.CRDT && message[0] !== CommsMessage.CRDT_AUTHORITATIVE) return message
      const tagged = new Uint8Array(message.length + 16)
      tagged.set(message)
      tagged.set(frame([16, stamp, instance, message[0] === CommsMessage.CRDT ? ++revision : 0]), message.length)
      return tagged
    },
    snapshot(request: Uint8Array, chunks: Uint8Array[]) {
      const parts: Uint8Array[] = []
      const limit = 12 * 1024 - 21
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i += limit) parts.push(chunk.subarray(i, i + limit))
      }
      if (!parts.length) parts.push(new Uint8Array())
      if (parts.length > maxChunks) return []
      return parts.map((chunk, index) => frame([instance, field(request), revision, index, parts.length], chunk))
    }
  }
}

function signal() {
  const listeners = new Set<() => void>()
  return {
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    emit() {
      for (const fn of Array.from(listeners)) {
        try {
          Promise.resolve(fn()).catch(console.error)
        } catch (error) {
          console.error(error)
        }
      }
    }
  }
}

export function createRecovery(
  restart: () => void,
  apply: (chunks: Uint8Array[], replace: boolean) => void,
  delta: (data: Uint8Array, correction: boolean) => void,
  ready: () => void,
  progress: () => void
) {
  const connected = signal()
  const disconnected = signal()
  const retired = new Set<number>()
  let instance = 0
  let revision = 0
  let silence = 0
  let request = 0
  let expected = 0
  let base = 0
  let published = false
  let pending = false
  let applied = false
  let size = 0
  const parts = new Map<number, Uint8Array>()
  const changes: { seq: number; bytes: Uint8Array; correction: boolean }[] = []

  function clear() {
    parts.clear()
    changes.length = 0
    expected = size = request = 0
  }

  function pause() {
    clear()
    pending = false
    if (published) disconnected.emit()
    published = false
  }

  function retry() {
    pause()
    restart()
  }

  function observe(id: number) {
    if (!id || retired.has(id)) return false
    silence = 0
    if (instance === id) return true
    if (instance) {
      retired.add(instance)
      if (retired.size > 32) retired.delete(Array.from(retired)[0])
      instance = id
      revision = 0
      retry()
      return false
    }
    instance = id
    return true
  }

  return {
    onServerReady: connected.subscribe,
    onServerDisconnected: disconnected.subscribe,
    reset() {
      pause()
      instance = revision = silence = 0
      retired.clear()
    },
    request() {
      clear()
      request = randomId()
      return frame([request])
    },
    legacy() {
      return !instance
    },
    heartbeat(bytes: Uint8Array) {
      if (bytes.length !== 8 || !observe(field(bytes))) return
      if (!request && ((!pending && !published) || field(bytes, 4) > revision)) retry()
    },
    tick(dt: number) {
      if (instance && (silence += dt) >= 8 && (published || pending)) retry()
      // The ECS receives transport messages at the start of the following update.
      if (pending) {
        pending = false
        published = true
        ready()
        connected.emit()
      }
    },
    receive(bytes: Uint8Array, correction: boolean) {
      const offset = bytes.length - 16
      if (offset < 0 || field(bytes, offset) !== 16 || field(bytes, offset + 4) !== stamp) {
        if (!instance) delta(bytes, correction)
        return
      }
      if (!observe(field(bytes, offset + 8))) return
      const seq = field(bytes, offset + 12)
      const data = bytes.subarray(0, offset)
      if (request) {
        size += bytes.length
        if (size > maxBytes || changes.length >= 4096) return retry()
        changes.push({ seq, bytes: data, correction })
      } else if (!published && !pending) retry()
      else if (correction || seq > revision) {
        if (!correction && seq !== ++revision) return retry()
        delta(data, correction)
      }
    },
    receivePart(bytes: Uint8Array) {
      if (bytes.length < 20 || !request || field(bytes, 4) !== request || !observe(field(bytes))) return
      const index = field(bytes, 12)
      const count = field(bytes, 16)
      if (index >= count || count > maxChunks || parts.has(index)) return
      if (expected && (expected !== count || base !== field(bytes, 8))) return retry()
      base = field(bytes, 8)
      expected = count
      size += bytes.length
      if (size > maxBytes) return retry()
      parts.set(index, bytes.subarray(20))
      if (parts.size !== count) return progress()
      revision = base
      const replay: typeof changes = []
      for (const change of changes) {
        if (!change.correction) {
          if (change.seq <= revision) continue
          if (change.seq !== revision + 1) return retry()
          revision = change.seq
        }
        replay.push(change)
      }
      // Reassemble before parsing. A single component can span several packets.
      const snapshot = new Uint8Array(Array.from(parts.values()).reduce((length, part) => length + part.length, 0))
      let offset = 0
      for (let i = 0; i < count; i++) {
        const part = parts.get(i)!
        snapshot.set(part, offset)
        offset += part.length
      }
      apply([snapshot], applied)
      applied = true
      for (const change of replay) delta(change.bytes, change.correction)
      clear()
      pending = true
    }
  }
}
