// Plays a scene bundle against a fake engine in a fresh V8 context: `onStart`, then `onUpdate` a
// number of times, as a scene runtime calls them. Records what every update sends with
// `crdtSendToRenderer`, every `~system` call the scene makes, what it logs, and what it reads
// that a build cannot know in advance: timers, `Math.random`, the clock. The build plays a scene
// to find out whether all it does is its first tick (../build.mjs); the tests play both builds of
// a scene to compare what they send.
//
// The calls the SDK's own `onStart` and `onUpdate` wait for are answered at once; any other call
// is answered after the update it was made in, before the next one, as an engine answers it on a
// later frame. So a scene's `await` lands its next changes in the next update, whatever the
// runtime awaits inside `onUpdate`.

import vm from 'node:vm'

/**
 * @typedef {{ type: number, entity: number, component?: number, timestamp?: number, data?: Uint8Array }} Message
 * @typedef {{
 *   sent: Uint8Array[],
 *   calls: string[],
 *   logs: string[],
 *   unknowable: string[]
 * }} Played
 *   `sent`: what each `onUpdate` sent, in order; `calls`: every `~system` method called,
 *   `<module>.<method>`, in order; `unknowable`: what the scene read that a build cannot know
 *   (`setTimeout`, `Math.random`, `Date`, ...), each once.
 */

// answered at once
const AT_ONCE = {
  crdtSendToRenderer: { data: [] },
  crdtGetState: { hasEntities: false, data: [] },
  sendBatch: { events: [] },
  subscribe: {},
  unsubscribe: {},
  getSceneInformation: { urn: '', content: [], metadataJson: '{}', baseUrl: '' }
}
// answered after the update
const LATER = {
  getWorldTime: { seconds: 43200 },
  getRealm: { realmInfo: undefined }
}

// Replaces, inside the scene's context, what a scene can read that differs from run to run, with
// the same thing that also notes it was read.
const WATCH = `(() => {
  const note = globalThis.__note
  delete globalThis.__note
  const random = Math.random
  Math.random = function random_() { note('Math.random'); return random() }
  const RealDate = Date
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args) { if (args.length === 0) note('Date'); return new target(...args) },
    apply() { note('Date'); return RealDate() },
    get(target, key) {
      if (key === 'now') return () => { note('Date.now'); return RealDate.now() }
      return Reflect.get(target, key)
    }
  })
})()`

/**
 * @param {string} code the bundle
 * @param {{ updates?: number, filename?: string }} [options]
 * @returns {Promise<Played>}
 */
export async function play(code, { updates = 5, filename = 'scene.js' } = {}) {
  /** @type {Uint8Array[]} */
  const sent = []
  /** @type {string[]} */
  const calls = []
  /** @type {string[]} */
  const logs = []
  /** @type {Set<string>} */
  const unknowable = new Set()
  /** @type {(() => void)[]} */
  let pending = []
  const log = (...args) => logs.push(args.map(String).join(' '))
  const note = (what) => unknowable.add(what)

  function systemModule(id) {
    return new Proxy(
      {},
      {
        get(_, name) {
          if (typeof name !== 'string' || name === 'then') return undefined
          return async (body) => {
            calls.push(`${id.slice('~system/'.length)}.${name}`)
            if (name === 'crdtSendToRenderer') sent.push(new Uint8Array(body?.data ?? []))
            if (name in AT_ONCE) return AT_ONCE[name]
            return new Promise((resolve) => pending.push(() => resolve(LATER[name] ?? {})))
          }
        }
      }
    )
  }
  const timer =
    (name, real) =>
    (...args) => {
      note(name)
      return real(...args)
    }

  const module = { exports: {} }
  const context = vm.createContext({
    console: { log, info: log, warn: log, error: log, debug: log, trace: log },
    TextEncoder,
    TextDecoder,
    setTimeout: timer('setTimeout', setTimeout),
    setInterval: timer('setInterval', setInterval),
    setImmediate: timer('setImmediate', setImmediate),
    clearTimeout,
    clearInterval,
    __note: note
  })
  vm.runInContext(WATCH, context)
  const wrapped = vm.runInContext(`(function (exports, require, module) {${code}\n})`, context, { filename })
  wrapped(
    module.exports,
    (id) => {
      if (id.startsWith('~system/')) return systemModule(id)
      throw new Error(`the scene requires ${id}`)
    },
    module
  )
  const scene = module.exports
  await scene.onStart?.()
  for (let k = 0; k < updates; k++) {
    await scene.onUpdate?.(1 / 30)
    const answers = pending
    pending = []
    for (const answer of answers) answer()
    // the scene's code waiting on them runs to its next wait
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { sent, calls, logs, unknowable: [...unknowable] }
}

/**
 * The CRDT messages of one payload.
 * @param {Uint8Array} payload
 * @returns {Message[]}
 */
export function messages(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  /** @type {Message[]} */
  const out = []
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

const TYPES = { 1: 'PUT', 2: 'DELETE', 3: 'DELETE_ENTITY', 4: 'APPEND' }

/**
 * One line for a message.
 * @param {Message} message
 */
export function describe(message) {
  const data = message.data ? ` ${Buffer.from(message.data).toString('hex')}` : ''
  const component = message.component === undefined ? '' : ` c${message.component} t${message.timestamp}`
  return `${TYPES[message.type] ?? message.type} e${message.entity}${component}${data}`
}
