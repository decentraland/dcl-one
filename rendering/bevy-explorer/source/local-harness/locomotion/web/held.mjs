import { atEachFps, makeAttempts, quantile, tally } from './attempts.mjs'
import { isVector, planar, difference } from './observations.mjs'
import { rebindForward } from './tape.mjs'

// One tape for both builds: every wait below is wall time, never a reaction to what the avatar does.
const LEAD_MS = 900
const WATCH_MS = 900
const REPEAT_MS = 33
const READ_AFTER = [250, 150]
const ATTEMPTS_PER_TELEPORT = 3
// Release-to-press gaps as a share of the nominal frame. A longer gap crosses a frame boundary more often.
const GAPS = [0, 0.25, 0.5]
const STOPPED_MPS = 0.5
const KEPT_SHARE = 0.85

const FOCUS_HUD = `(() => {
  const target = [...document.querySelectorAll('button')].find(node => {
    const box = node.getBoundingClientRect()
    return !node.disabled && box.width > 8 && box.height > 8 && node.checkVisibility() && node.tabIndex >= 0
  })
  if (!target) return null
  target.focus({ preventScroll: true })
  return { label: target.getAttribute('aria-label') ?? target.textContent.trim().slice(0, 40), at: performance.now(),
    taken: document.activeElement === target }
})()`
const FOCUS_CANVAS = `document.getElementById('mygame-canvas').focus({ preventScroll: true })`

export async function playHeld(probe, { fpsList, attempts, realmOrigin }, evidence, checks, metrics) {
  const { wait, dispatch, repeat, evaluate } = probe
  const rows = metrics.held = []
  const { attempt: play, until } = await makeAttempts(probe, { realmOrigin, perTeleport: ATTEMPTS_PER_TELEPORT }, evidence, rows)
  let fps

  const attempt = (kind, code, index, drive) => play(kind, code, fps, index, (data, id, read) =>
    drive(data, id, () => READ_AFTER.reduce((done, ms) => done.then(() => wait(ms)).then(read), Promise.resolve())))

  // The player is holding the key from `from` to `to` (DOM time): did the avatar keep going?
  function motion(data, from, to) {
    const lead = data.frames.filter(frame => frame.t < from && frame.t > from - 250 && isVector(frame.requested) && isVector(frame.actual))
    const held = data.frames.filter(frame => frame.t > from && frame.t < to && isVector(frame.requested) && isVector(frame.actual))
    if (!lead.length || held.length < 3) return null
    const beforeMps = planar(lead.at(-1).requested)
    const requested = held.map(frame => planar(frame.requested))
    const seconds = (held.at(-1).t - held[0].t) / 1000
    const movedM = planar(difference(held.at(-1).position, held[0].position))
    const standingMs = held.slice(1).reduce((all, frame, i) => all +
      (planar(frame.requested) < STOPPED_MPS ? frame.t - held[i].t : 0), 0)
    return { beforeMps, beforeActualMps: planar(lead.at(-1).actual), standingMs, minRequestedMps: Math.min(...requested), endRequestedMps: requested.at(-1),
      endActualMps: planar(held.at(-1).actual), heldS: seconds, movedM, expectedM: beforeMps * seconds,
      claimed: held.some(frame => frame.claimed) }
  }
  // Stopped: at the end of the hold the controller asks for no movement, or the avatar has none.
  const outcome = m => Math.min(m.endRequestedMps, m.endActualMps) < STOPPED_MPS ? 'stopped'
    : m.minRequestedMps < KEPT_SHARE * m.beforeMps ? 'dipped' : 'kept'
  const walking = m => m && Math.min(m.beforeMps, m.beforeActualMps) >= 1

  async function notch(code, index) {
    const gap = GAPS[index % GAPS.length] * 1000 / fps
    // Whole frames of lead would put every release at the same point of a frame.
    const lead = LEAD_MS + (index % 4) / 4 * 1000 / fps
    const { data, row } = await attempt('notch', code, index, async (data, id, read) => {
      const start = performance.now()
      await Promise.all([dispatch(code, true, id), read()])
      await until(start + lead)
      const up = dispatch(code, false, id)
      if (gap) await until(performance.now() + gap)
      await Promise.all([up, dispatch(code, true, id), read()])
      await until(start + lead + gap + WATCH_MS)
      await dispatch(code, false, id)
    })
    const [, up, down, last] = data.dom
    const sequence = data.dom.map(event => event.type).join()
    if (sequence !== 'keydown,keyup,keydown,keyup') throw Error(`${row.id}: unexpected DOM keys ${sequence}`)
    // The scene ticks once per engine frame and stamps every row with its tick. Rows of one tick stay
    // readable together. When the pair crossed a frame, only its later row may be left.
    const [press, ...pair] = data.received
    const release = pair.pop()
    const seen = pair.length > 0 && pair.length < 3 && press.down && !release.down
    const oneTick = pair.length === 2 && pair[0].tick === pair[1].tick
    const frames = data.frames.filter(frame => frame.t > data.dom[0].callbackMs && frame.t < last.callbackMs).length
    row.ticksPerFrame = seen ? (release.tick - press.tick) / frames : null
    const moved = motion(data, down.callbackMs, last.callbackMs)
    row.gapMs = down.callbackMs - up.callbackMs
    row.validity = !data.cleanStart || !walking(moved) ? 'no-clean-motion' : !seen ? 'edges-not-observed'
      : row.ticksPerFrame < 0.9 ? 'scene-behind-frames' : oneTick ? 'one-frame' : 'two-frames'
    row.order = oneTick ? pair.map(edge => edge.down ? 'Down' : 'Up').join('-') : null
    Object.assign(row, moved, { outcome: moved && outcome(moved) })
  }

  async function focusLeaves(code, index) {
    const { data, row } = await attempt('focus', code, index, async (data, id, read) => {
      const start = performance.now()
      const sent = [dispatch(code, true, id), read()]
      let next = start + 500 // the usual delay before a keyboard repeats
      const repeats = async end => {
        for (; next < end; next += REPEAT_MS) { await until(next); sent.push(repeat(code, id)) }
        await until(end)
      }
      await repeats(start + LEAD_MS)
      data.hud = await evaluate(FOCUS_HUD)
      sent.push(read())
      await repeats(start + LEAD_MS + WATCH_MS)
      await Promise.all([...sent, dispatch(code, false, id)])
      await wait(50)
      await evaluate(FOCUS_CANVAS)
    })
    if (!data.hud?.taken) throw Error('No HUD button took the focus')
    const last = data.dom.at(-1)
    const after = data.dom.filter(event => event.repeat && event.callbackMs > data.hud.at)
    const moved = motion(data, data.hud.at, last.callbackMs)
    row.hud = data.hud.label
    row.validity = !data.cleanStart || !walking(moved) ? 'no-clean-motion' : moved.claimed ? 'keyboard-claimed'
      : after.length < 3 || last.type !== 'keyup' ? 'repeats-not-observed' : 'valid'
    row.repeatsAfterFocus = after.length
    Object.assign(row, moved, { outcome: moved && outcome(moved) })
  }

  async function ordinary(code, index) {
    const { data, row } = await attempt('ordinary', code, index, async (data, id, read) => {
      const start = performance.now()
      await Promise.all([dispatch(code, true, id), read()])
      await until(start + LEAD_MS + WATCH_MS)
      await dispatch(code, false, id)
      await wait(400)
    })
    const [down, up] = data.dom
    const moved = motion(data, down.callbackMs + LEAD_MS, up.callbackMs)
    const stop = data.frames.find(frame => frame.t > up.callbackMs && isVector(frame.actual) && planar(frame.actual) < STOPPED_MPS)
    // A hold that never moves the avatar stays valid and counts as stopped.
    const [press, release] = data.received
    row.validity = !data.cleanStart || !moved ? 'no-clean-motion'
      : data.received.length === 2 && press.down && !release.down ? 'valid' : 'edges-not-observed'
    Object.assign(row, moved, { outcome: moved && outcome(moved), stopAfterMs: stop ? stop.t - up.callbackMs : null })
  }

  function summarize(kind, code) {
    const cell = rows.filter(row => row.kind === kind && row.code === code && row.fps === fps)
    const good = cell.filter(row => ['one-frame', 'valid'].includes(row.validity))
    const share = list => quantile(list.map(row => row.movedM / row.expectedM), 0.5)
    const observations = { kind, code, fps, attempts: cell.length, valid: good.length,
      stopped: good.filter(row => row.outcome === 'stopped').length, dipped: good.filter(row => row.outcome === 'dipped').length,
      movedShare: share(good), standingMs: quantile(good.map(row => row.standingMs), 0.5), endRequestedMps: quantile(good.map(row => row.endRequestedMps), 0.5),
      excluded: tally(cell.filter(row => !good.includes(row)), 'validity') }
    if (kind === 'notch') {
      observations.order = tally(good, 'order')
      observations.twoFrameOutcomes = tally(cell.filter(row => row.validity === 'two-frames'), 'outcome')
    }
    if (kind === 'ordinary') observations.stopAfterMs = quantile(good.map(row => row.stopAfterMs ?? Infinity), 0.5)
    const broken = kind === 'ordinary'
      ? good.some(row => row.outcome !== 'kept' || row.stopAfterMs === null) : observations.stopped > 0
    checks.push({ id: `${kind}-${code}-${fps}fps`, evidence: 'input-evidence.json', observations,
      status: broken ? 'fail' : good.length < Math.max(3, cell.length / 3) ? 'inconclusive' : 'pass' })
    console.log(JSON.stringify(observations))
  }

  async function cell(kind, code, count, run) {
    for (let i = 0; i < count; i++) await run(code, i)
    summarize(kind, code)
  }
  const eachFps = async body => {
    metrics.frames = await atEachFps(probe, fpsList, evidence, cap => { fps = cap; return body() })
  }
  const few = Math.max(3, Math.ceil(attempts / 3))
  await eachFps(async () => {
    await cell('ordinary', 'KeyW', few, ordinary)
    await cell('ordinary', 'KeyD', few, ordinary)
    await cell('notch', 'KeyW', attempts, notch)
    await cell('notch', 'KeyD', attempts, notch)
    await cell('focus', 'KeyW', few, focusLeaves)
  })
  evidence.remap = await rebindForward(evaluate)
  if (!evidence.remap.supported) throw Error(`Forward was not rebound to G: ${evidence.remap.reason}`)
  await eachFps(() => cell('notch', 'KeyG', attempts, notch))
}
