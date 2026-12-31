import { setTimeout as sleep } from 'node:timers/promises'

const KEY = {
  KeyW: ['w', 87], KeyA: ['a', 65], KeyS: ['s', 83], KeyD: ['d', 68],
  KeyG: ['g', 71], Space: [' ', 32],
}
export const ACTION = {
  KeyW: 'IA_FORWARD', KeyA: 'IA_LEFT', KeyS: 'IA_BACKWARD', KeyD: 'IA_RIGHT',
  KeyG: 'IA_FORWARD', Space: 'IA_JUMP',
}
const ACTION_BY_VALUE = { 4: 'IA_FORWARD', 5: 'IA_BACKWARD', 6: 'IA_RIGHT', 7: 'IA_LEFT', 8: 'IA_JUMP' }
const TRACK_CENTRE = [384, 704]

export const planar = vector => Math.hypot(vector[0], vector[2])
export const difference = (after, before) => after.map((v, i) => v - before[i])
export const dot = (a, b) => a[0] * b[0] + a[2] * b[2]
export const alignment = (a, b) => planar(a) && planar(b) ? dot(a, b) / (planar(a) * planar(b)) : null
export const isVector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
export const isAtCentre = position => isVector(position) &&
  Math.hypot(position[0] - TRACK_CENTRE[0], position[2] - TRACK_CENTRE[1]) < 0.75
export const isRest = motion => motion.grounded === true &&
  Math.hypot(...motion.actual) < 0.1 && Math.hypot(...motion.requested) < 0.1

const FOCUS = `(() => {
  const canvas = document.getElementById('mygame-canvas');
  return { focused: document.hasFocus(), visible: document.visibilityState === 'visible',
    isolated: self.crossOriginIsolated, canvasFocused: document.activeElement === canvas,
    inner: [innerWidth, innerHeight], canvas: [canvas.width, canvas.height], dpr: devicePixelRatio };
})()`

export const canvasReady = state => state.focused && state.visible && state.isolated && state.canvasFocused &&
  state.canvas.every(value => Number.isInteger(value) && value > 0)

// PBPointerEventsResult in the SDK protocol. /crdt_snapshot emits known components as
// objects and unknown ones as "CRDT timestamp:base64 payload". Only the protobuf's
// button, state, ordinal and tick fields affect the smoke.
function decodePointer(encoded) {
  const match = /^\d+:([A-Za-z0-9+/]+={0,2})$/.exec(encoded)
  if (!match) throw Error('Unsupported raw pointer result')
  const bytes = Buffer.from(match[1], 'base64')
  const values = { 1: 0, 4: 0, 5: 0, 7: 0 }
  let pos = 0
  function readVarint() {
    let result = 0
    for (let shift = 0; shift <= 63; shift += 7) {
      if (pos >= bytes.length) throw Error('Truncated pointer result')
      const byte = bytes[pos++]
      result += (byte & 127) * 2 ** shift
      if (byte < 128) return result
    }
    throw Error('Invalid pointer-result varint')
  }
  while (pos < bytes.length) {
    const tag = readVarint()
    const field = Math.floor(tag / 8)
    if (!field) throw Error('Invalid pointer-result field')
    switch (tag % 8) {
      case 0: {
        const value = readVarint()
        if (Object.hasOwn(values, field)) values[field] = value
        break
      }
      case 1: pos += 8; break
      case 2: { const length = readVarint(); pos += length; break }
      case 5: pos += 4; break
      default: throw Error('Unsupported pointer-result field')
    }
    if (pos > bytes.length) throw Error('Truncated pointer result')
  }
  return { button: values[1], state: values[4], timestamp: values[5], tickNumber: values[7] }
}

function pointerRows(raw) {
  return raw.flatMap(value => {
    const row = typeof value === 'string' ? decodePointer(value) : value
    const action = typeof row.button === 'number' ? ACTION_BY_VALUE[row.button] : row.button
    if (!Object.values(ACTION).includes(action)) return []
    // Both numeric and named protobuf defaults appear across console versions.
    const state = row.state ?? 0
    if (![0, 1, 'PET_DOWN', 'PET_UP'].includes(state)) return []
    const timestamp = row.timestamp ?? 0
    const tick = row.tickNumber ?? row.tick_number
    if (!Number.isInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) throw Error('Invalid pointer ordinal')
    return [{ action, down: state === 'PET_DOWN' || state === 1,
      ordinal: timestamp, tick: Number.isSafeInteger(tick) && tick >= 0 ? tick : null }]
  }).sort((a, b) => a.ordinal - b.ordinal)
}

export const orderMatches = (rows, expected) => rows.length === expected.length &&
  rows.every((row, i) => row.action === expected[i][0] && row.down === expected[i][1])
export const equalTick = rows => rows.length === 2 && Number.isSafeInteger(rows[0].tick) && rows[0].tick === rows[1].tick

export function makeObservations({ cdp, evaluate }, signal, evidence) {
  const held = new Set()
  const wait = ms => sleep(ms, null, { signal })
  async function rpc(line) {
    signal.throwIfAborted()
    return await evaluate(`(async () => {
      const lo = performance.now();
      const raw = await window.engine_console_command(${JSON.stringify(line)});
      const hi = performance.now();
      let outer;
      try { outer = JSON.parse(raw); } catch { outer = raw; }
      if (outer && typeof outer === 'object' && typeof outer.error === 'string') throw Error(outer.error);
      let value = outer;
      if (outer && typeof outer === 'object' && typeof outer.reply === 'string') {
        try { value = JSON.parse(outer.reply); } catch { value = outer.reply; }
      }
      return { lo, hi, value };
    })()`)
  }
  const command = async line => (await rpc(line)).value
  const focus = async () => await evaluate(FOCUS)
  const requireFocus = async () => {
    if (!canvasReady(await focus())) throw Error('Input canvas lost focus, visibility or cross-origin isolation')
  }
  async function startCapture() {
    await evaluate(`(() => {
      document.getElementById('mygame-canvas').focus({preventScroll: true});
      const dom = [], focusChanges = [];
      const capture = event => dom.push({ code: event.code, type: event.type, domMs: event.timeStamp,
        callbackMs: performance.now(), target: event.target?.id, trusted: event.isTrusted, repeat: event.repeat,
        focused: document.hasFocus(), visible: document.visibilityState === 'visible' });
      const focus = event => focusChanges.push({ type: event.type, ms: performance.now(), documentFocused: document.hasFocus(),
        canvasFocused: document.activeElement?.id === 'mygame-canvas', visible: document.visibilityState === 'visible' });
      for (const kind of ['keydown', 'keyup']) addEventListener(kind, capture, true);
      for (const kind of ['focus', 'blur']) addEventListener(kind, focus, true);
      document.addEventListener('visibilitychange', focus);
      globalThis.__locomotionSmokeRead = () => ({ timeOrigin: performance.timeOrigin, dom, focusChanges });
    })()`)
    await requireFocus()
  }
  const readCapture = () => evaluate('globalThis.__locomotionSmokeRead?.() ?? null')

  function dispatch(code, down, trial) {
    const [key, windowsVirtualKeyCode] = KEY[code]
    const type = down ? 'keydown' : 'keyup'
    if (down === held.has(code)) throw Error(`Invalid test key lifecycle for ${code}`)
    if (down) held.add(code)
    else held.delete(code)
    const row = { trial, code, type, sentNodeMs: performance.now(), ackNodeMs: null }
    evidence.sends.push(row)
    return cdp.send('Input.dispatchKeyEvent', {
      type: down ? 'rawKeyDown' : 'keyUp', code, key, windowsVirtualKeyCode,
    }).then(() => { row.ackNodeMs = performance.now() })
  }
  // The keyboard repeats a key that stays down. It changes no key state.
  function repeat(code, trial) {
    const [key, windowsVirtualKeyCode] = KEY[code]
    if (!held.has(code)) throw Error(`Cannot repeat ${code}: it is not held`)
    const row = { trial, code, type: 'keydown', repeat: true, sentNodeMs: performance.now(), ackNodeMs: null }
    evidence.sends.push(row)
    return cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', code, key, windowsVirtualKeyCode, autoRepeat: true,
    }).then(() => { row.ackNodeMs = performance.now() })
  }
  async function releaseAll() {
    // After an interrupted/erroring transport, a pending keyDown may have reached Chrome.
    for (const code of held) {
      const [key, windowsVirtualKeyCode] = KEY[code]
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode },
        undefined, 800).catch(() => {})
    }
    held.clear()
  }

  async function world() {
    const sample = await rpc('/world_state')
    const value = sample.value ?? {}
    const { inWorld, realmConnected, outOfWorld, keyboardClaimed, signedIn, guest, arrivals, position,
      realmName, realmOrigin } = value
    if (!isVector(position)) throw Error('/world_state lacks a physical pose')
    return { lo: sample.lo, hi: sample.hi,
      value: { inWorld, realmConnected, outOfWorld, keyboardClaimed, signedIn, guest, arrivals, position, realmName, realmOrigin } }
  }
  async function readyWorld(expectedOrigin) {
    const sample = await world()
    const state = sample.value
    if (!state.inWorld || !state.realmConnected || state.outOfWorld !== false ||
        state.keyboardClaimed !== false || state.realmOrigin !== expectedOrigin || state.signedIn !== true) {
      throw Error('Local world, realm, or keyboard authority not confirmed by /world_state')
    }
    return sample
  }
  async function movement() {
    const sample = await rpc('/movement_state')
    const value = sample.value ?? {}
    if (!isVector(value.actual) || !isVector(value.requested) || typeof value.grounded !== 'boolean') {
      throw Error('/movement_state lacks grounded and physical velocities')
    }
    return sample
  }
  async function state() {
    const motion = await movement()
    const pose = await world()
    return { motion, pose }
  }
  async function pointers() {
    const sample = await rpc('/crdt_snapshot')
    if (!sample.value || typeof sample.value !== 'object' || Array.isArray(sample.value)) {
      throw Error('/crdt_snapshot did not return a scene store')
    }
    const entry = sample.value['0']?.PointerEventsResult ?? sample.value['0']?.[1063] ?? []
    const raw = Array.isArray(entry) ? entry : [entry]
    const engine = sample.value['0']?.EngineInfo
    return { lo: sample.lo, hi: sample.hi, raw, rows: pointerRows(raw),
      clock: { t: sample.hi, frame: engine?.frameNumber ?? null, tick: engine?.tickNumber ?? null } }
  }
  async function makePointerWindow(evidenceRow) {
    const start = await pointers()
    evidenceRow.pointerSnapshots = [start]
    const watermark = start.rows.at(-1)?.ordinal ?? -1
    const seen = new Map()
    return {
      rows: () => [...seen.values()].sort((a, b) => a.ordinal - b.ordinal),
      async watch(ms) {
        const until = performance.now() + ms
        do {
          const sample = await pointers()
          evidenceRow.pointerSnapshots.push(sample)
          for (const row of sample.rows) {
            if (row.ordinal <= watermark) continue
            const prior = seen.get(row.ordinal)
            if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw Error('Scene pointer ordinal was reused')
            seen.set(row.ordinal, row)
          }
          if (performance.now() < until) await wait(25)
        } while (performance.now() < until)
      },
    }
  }
  return { wait, rpc, command, focus, requireFocus, startCapture, readCapture, dispatch, repeat, pointers,
    releaseAll, readyWorld, movement, world, state, makePointerWindow, evaluate }
}
