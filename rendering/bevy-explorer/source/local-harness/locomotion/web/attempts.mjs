import { ACTION, isAtCentre, isRest } from './observations.mjs'

const SETTLE_MS = 450

export const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : null
}
export const spread = values => ({ n: values.length, p50: quantile(values, 0.5), p95: quantile(values, 0.95),
  max: values.length ? Math.max(...values) : null })
export const tally = (list, key) => list.reduce((all, row) => ({ ...all, [row[key]]: (all[row[key]] ?? 0) + 1 }), {})
export const intervals = frames => frames.slice(1).map((frame, i) => frame.t - frames[i].t)

// The console answers once per engine frame, so asking again on each reply gives one row per frame,
// stamped on the clock that also stamps the DOM key events.
const RECORDER = `(() => {
  const parse = raw => { const outer = JSON.parse(raw); if (outer?.error) throw Error(outer.error);
    return typeof outer?.reply === 'string' ? JSON.parse(outer.reply) : outer }
  globalThis.__frameRecorder = {
    start() {
      const run = this.run = { on: true, rows: [], error: null }
      run.done = (async () => {
        try {
          while (run.on) {
            const [motion, world] = (await Promise.all([window.engine_console_command('/movement_state'),
              window.engine_console_command('/world_state')])).map(parse)
            run.rows.push({ t: performance.now(), requested: motion.requested, actual: motion.actual,
              grounded: motion.grounded, position: world.position, claimed: world.keyboardClaimed })
          }
        } catch (error) { run.error = String(error) }
      })()
    },
    async stop() { this.run.on = false; await this.run.done; return { rows: this.run.rows, error: this.run.error } },
  }
})()`

/** Plays one attempt at a time: a clean start, the keys that `drive` sends, and a row per engine frame meanwhile. */
export async function makeAttempts(probe, { realmOrigin, perTeleport }, evidence, rows) {
  const { wait, state, readyWorld, command, pointers, readCapture, evaluate } = probe
  await evaluate(RECORDER)
  let sinceTeleport = perTeleport

  async function rest(centre) {
    const until = performance.now() + 6500
    while (performance.now() < until) {
      const now = await state()
      if (isRest(now.motion.value) && (!centre || isAtCentre(now.pose.value.position))) return true
      await wait(60)
    }
    return false
  }
  async function until(target) {
    const left = target - performance.now()
    if (left > 18) await wait(left - 17)
    while (performance.now() < target) { /* a timer is coarser than a frame */ }
  }

  async function attempt(kind, code, fps, index, drive) {
    if (sinceTeleport >= perTeleport) {
      await readyWorld(realmOrigin)
      await command('/teleport 24 44 --spawn track-centre')
      sinceTeleport = 0
    }
    const cleanStart = await rest(sinceTeleport === 0)
    sinceTeleport++
    const id = `${kind}-${code}-${fps}-${index}`
    const before = await pointers()
    const watermark = before.rows.at(-1)?.ordinal ?? -1
    const domFrom = (await readCapture()).dom.length
    const received = new Map()
    const data = { id, kind, code, fps, cleanStart, clock: [before.clock] }
    // The store keeps only the rows of the scene's latest input tick, so read it between the edges too.
    const read = async () => {
      const sample = await pointers()
      data.clock.push(sample.clock)
      for (const edge of sample.rows) {
        if (edge.ordinal > watermark && edge.action === ACTION[code]) received.set(edge.ordinal, edge)
      }
    }
    evidence.trials.push(data)
    await evaluate('globalThis.__frameRecorder.start()')
    await drive(data, id, read)
    await wait(SETTLE_MS)
    const recording = await evaluate('globalThis.__frameRecorder.stop()')
    if (recording.error) throw Error(`Frame recorder: ${recording.error}`)
    data.frames = recording.rows
    await read()
    data.received = [...received.values()].sort((a, b) => a.ordinal - b.ordinal)
    data.dom = (await readCapture()).dom.slice(domFrom).filter(row => row.trusted)
    const row = { id, kind, code, fps, cleanStart, received: data.received.map(edge => `${edge.down ? 'Down' : 'Up'}@${edge.tick}`),
      frameMs: spread(intervals(data.frames)) }
    rows.push(row)
    return { data, row }
  }

  return { attempt, until }
}

/** Runs `body` at each frame cap and returns the frame intervals seen in its attempts. */
export async function atEachFps({ command, wait }, fpsList, evidence, body) {
  const frames = {}
  for (const fps of fpsList) {
    const reply = await command(`/session_graphics fps ${fps}`)
    if (!String(reply).includes(`fps set to ${fps}`)) throw Error('Engine did not acknowledge the session FPS override')
    await wait(1200)
    await body(fps)
    frames[fps] = spread(evidence.trials.filter(trial => trial.fps === fps).flatMap(trial => intervals(trial.frames)))
  }
  return frames
}

export function verifyTapeInput({ page, sends }) {
  const dom = page?.dom.filter(event => event.trusted) ?? []
  if (!sends.length || dom.length !== sends.length || dom.some((event, i) => event.code !== sends[i].code ||
      event.type !== sends[i].type || event.repeat !== !!sends[i].repeat || !event.focused || !event.visible)) {
    throw Error('The trusted DOM keys differ from the keys that were sent')
  }
}
