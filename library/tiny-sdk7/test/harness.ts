// Plays a scene bundle (bin/index.js) against a fake engine in a fresh V8 context: `onStart`,
// then `onUpdate` a number of times, as a scene runtime calls them. Records what every update
// sends with `crdtSendToRenderer`, and every `~system` call the scene makes.
//
// The calls the SDK's own `onStart` and `onUpdate` wait for are answered at once; any other call
// is answered after the update it was made in, before the next one, as an engine answers it on a
// later frame. So a scene's `await` lands its next changes in the next update, whatever the
// runtime awaits inside `onUpdate`.

import fs from 'node:fs'
import vm from 'node:vm'

export type Message = {
  type: number
  entity: number
  component?: number
  timestamp?: number
  data?: Uint8Array
}

export type Played = {
  /** what each `onUpdate` sent, in order */
  sent: Uint8Array[]
  /** every `~system` method the scene called, `<module>.<method>`, in order */
  calls: string[]
  logs: string[]
}

// answered at once
const AT_ONCE: Record<string, unknown> = {
  crdtSendToRenderer: { data: [] },
  crdtGetState: { hasEntities: false, data: [] },
  sendBatch: { events: [] },
  subscribe: {},
  unsubscribe: {},
  getSceneInformation: { urn: '', content: [], metadataJson: '{}', baseUrl: '' }
}
// answered after the update
const LATER: Record<string, unknown> = {
  getWorldTime: { seconds: 43200 },
  getRealm: { realmInfo: undefined }
}

export async function play(bundle: string, updates = 5): Promise<Played> {
  const sent: Uint8Array[] = []
  const calls: string[] = []
  const logs: string[] = []
  let pending: (() => void)[] = []
  const log = (...args: unknown[]) => logs.push(args.map(String).join(' '))

  function systemModule(id: string) {
    return new Proxy(
      {},
      {
        get(_, name) {
          if (typeof name !== 'string' || name === 'then') return undefined
          return async (body: { data?: Uint8Array }) => {
            calls.push(`${id.slice('~system/'.length)}.${name}`)
            if (name === 'crdtSendToRenderer') sent.push(new Uint8Array(body.data ?? []))
            if (name in AT_ONCE) return AT_ONCE[name]
            return new Promise((resolve) => pending.push(() => resolve(LATER[name] ?? {})))
          }
        }
      }
    )
  }

  const module = { exports: {} as Record<string, (...args: unknown[]) => Promise<void>> }
  const context = vm.createContext({
    console: { log, info: log, warn: log, error: log, debug: log, trace: log },
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout
  })
  const wrapped = vm.runInContext(
    `(function (exports, require, module) {${fs.readFileSync(bundle, 'utf8')}\n})`,
    context,
    { filename: bundle }
  )
  wrapped(
    module.exports,
    (id: string) => {
      if (id.startsWith('~system/')) return systemModule(id)
      throw new Error(`the scene requires ${id}`)
    },
    module
  )
  const scene = module.exports
  await scene.onStart()
  for (let k = 0; k < updates; k++) {
    await scene.onUpdate(1 / 30)
    const answers = pending
    pending = []
    for (const answer of answers) answer()
    // the scene's code waiting on them runs to its next wait
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { sent, calls, logs }
}

/** The CRDT messages of one payload. */
export function messages(payload: Uint8Array): Message[] {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const out: Message[] = []
  let at = 0
  while (at + 8 <= payload.length) {
    const length = view.getUint32(at, true)
    const type = view.getUint32(at + 4, true)
    const entity = view.getUint32(at + 8, true)
    if (type === 1 || type === 4) {
      const size = view.getUint32(at + 20, true)
      out.push({
        type,
        entity,
        component: view.getUint32(at + 12, true),
        timestamp: view.getUint32(at + 16, true),
        data: payload.slice(at + 24, at + 24 + size)
      })
    } else if (type === 2) {
      out.push({ type, entity, component: view.getUint32(at + 12, true), timestamp: view.getUint32(at + 16, true) })
    } else out.push({ type, entity })
    at += length
  }
  if (at !== payload.length) throw new Error(`a payload of ${payload.length} bytes ends in the middle of a message`)
  return out
}

const TYPES: Record<number, string> = { 1: 'PUT', 2: 'DELETE', 3: 'DELETE_ENTITY', 4: 'APPEND' }

/** One line for a message. */
export function describe(message: Message): string {
  const data = message.data ? ` ${Buffer.from(message.data).toString('hex')}` : ''
  const component = message.component === undefined ? '' : ` c${message.component} t${message.timestamp}`
  return `${TYPES[message.type] ?? message.type} e${message.entity}${component}${data}`
}
