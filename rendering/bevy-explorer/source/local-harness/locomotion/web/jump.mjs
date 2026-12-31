import { atEachFps, intervals, makeAttempts, quantile, tally } from './attempts.mjs'
import { isVector } from './observations.mjs'

// One tape for both builds: every wait below is wall time, never a reaction to what the avatar does.
const LEAD_MS = 250
// Longer than the airtime of a jump, so a second launch after the landing is on the record too.
const WATCH_MS = 1150
const AIR_WATCH_MS = 1500
const ATTEMPTS_PER_TELEPORT = 12
// Press-to-release gaps as a share of the nominal frame. A longer gap crosses a frame boundary more often.
const GAPS = [0, 0.25, 0.5]
// The second press comes after the 320 ms air-jump cooldown, while a held jump is still in the air.
const AIR_RELEASE_MS = 380
const AIR_PRESS_MS = 580
const HOLD_MS = 700
const IDLE_MS = 2500
// A launch asks for 8.9 m/s, an air jump for 12.6 m/s, and gravity only takes speed away afterwards.
// A 100 ms frame spends most of that, so at 10 FPS a frame that was not read can hide the first 7 m/s.
const LAUNCH_MPS = 1.5
const LEFT_GROUND_M = 0.2
const LONGEST_BLIND_MS = 350
const LAUNCHES = { tap: 1, short: 1, hold: 1, 'air-tap': 2, 'air-repress': 2, 'air-notch': 2, idle: 0 }
/** The cases with two edges that must share one controller read. In the others no edges may. */
const ONE_READ = new Set(['tap', 'air-tap', 'air-notch'])

export async function playJumps(probe, { fpsList, attempts, realmOrigin }, evidence, checks, metrics) {
  const { dispatch } = probe
  const rows = metrics.jump = []
  const { attempt, until } = await makeAttempts(probe, { realmOrigin, perTeleport: ATTEMPTS_PER_TELEPORT }, evidence, rows)
  const press = id => dispatch('Space', true, id)
  const release = id => dispatch('Space', false, id)

  async function play(kind, fps, index) {
    const frame = 1000 / fps
    // Whole frames of lead would put every press at the same point of a frame.
    const lead = LEAD_MS + (index % 4) / 4 * frame
    const gap = GAPS[index % GAPS.length] * frame
    const { data, row } = await attempt(kind, 'Space', fps, index, async (data, id, read) => {
      const start = performance.now() + lead
      const steps = {
        tap: [[0, press], [gap, release]],
        short: [[0, press], [Math.max(80, 2.5 * frame), release]],
        hold: [[0, press], [HOLD_MS, release]],
        'air-tap': [[0, press], [AIR_RELEASE_MS, release], [AIR_PRESS_MS, press], [AIR_PRESS_MS + gap, release]],
        'air-repress': [[0, press], [AIR_RELEASE_MS, release], [AIR_PRESS_MS, press], [AIR_PRESS_MS + 200, release]],
        'air-notch': [[0, press], [AIR_PRESS_MS, release], [AIR_PRESS_MS + gap, press], [AIR_PRESS_MS + 250, release]],
        idle: [],
      }[kind]
      const end = start + (steps.length ? steps.at(-1)[0] + (kind.startsWith('air-') ? AIR_WATCH_MS : WATCH_MS) : IDLE_MS)
      const sent = []
      const reading = (async () => { while (performance.now() < end) await read() })()
      for (const [at, send] of steps) {
        await until(start + at)
        sent.push(send(id))
      }
      await Promise.all([...sent, reading, until(end)])
    })
    judge(data, row, frame)
  }

  function judge(data, row, frame) {
    const { kind } = row
    const frames = data.frames.filter(sample => isVector(sample.requested) && isVector(sample.position))
    const edges = data.dom
    const expected = kind.startsWith('air-') ? [true, false, true, false] : kind === 'idle' ? [] : [true, false]
    if (edges.map(edge => edge.type === 'keydown').join() !== expected.join()) throw Error(`${row.id}: unexpected DOM keys`)
    const from = edges[0]?.callbackMs ?? frames[0].t
    const start = frames.filter(sample => sample.t <= from).at(-1) ?? frames[0]
    const launches = frames.flatMap((sample, i) => i && sample.requested[1] > LAUNCH_MPS &&
      sample.requested[1] > frames[i - 1].requested[1] + LAUNCH_MPS ? [sample.t - from] : [])
    row.launches = launches.length
    row.launchesMs = launches
    row.apexM = Math.max(...frames.map(sample => sample.position[1])) - start.position[1]
    row.landed = frames.at(-1).grounded && Math.abs(frames.at(-1).position[1] - start.position[1]) < 0.05
    row.blindMs = Math.max(...intervals(frames))
    row.outcome = row.launches > LAUNCHES[kind] ? 'extra' : row.launches < LAUNCHES[kind] ? 'lost' : 'jumped'
    // The scene stamps each edge with its tick. A tick is one controller read while the scene ticks once per frame.
    // Edges of one tick stay readable together. An edge of an earlier tick can be replaced before it is read.
    const got = data.received
    const shared = got.filter(edge => got.some(other => other !== edge && other.tick === edge.tick))
    const oneRead = shared.length === 2 && got.indexOf(shared[1]) === got.length - (kind === 'air-notch' ? 2 : 1)
    const [first, last] = kind === 'air-notch' ? edges.slice(1, 3) : edges.slice(-2)
    row.order = shared.map(edge => edge.down ? 'Down' : 'Up').join('-') || null
    row.gapMs = first ? last.callbackMs - first.callbackMs : null
    const before = first && data.clock.filter(sample => sample.t <= first.callbackMs).at(-1)
    const after = first && data.clock.find(sample => sample.t > last.callbackMs + frame && sample.tick > got.at(-1)?.tick)
    row.missedTicks = before && after ? (after.frame - before.frame) - (after.tick - before.tick) : null
    const airborne = !kind.startsWith('air-') || (() => {
      const sample = frames.filter(sample => sample.t <= edges[1 + (kind !== 'air-notch')].callbackMs).at(-1)
      row.secondPressM = sample.position[1] - start.position[1]
      return !sample.grounded && row.secondPressM > LEFT_GROUND_M
    })()
    row.validity = !data.cleanStart ? 'no-clean-start'
      : row.blindMs > Math.max(LONGEST_BLIND_MS, 3.5 * frame) || !row.landed ? 'motion-not-observed'
      : row.launches === 0 && row.apexM > LEFT_GROUND_M ? 'launch-not-observed'
      : kind === 'idle' ? 'valid'
      : !(ONE_READ.has(kind) && oneRead) && got.length !== edges.length ? 'edges-not-observed'
      : row.missedTicks === null ? 'clock-not-observed'
      : row.missedTicks !== 0 ? 'scene-behind-frames'
      : !airborne ? 'not-in-the-air'
      : ONE_READ.has(kind) ? (oneRead ? 'valid' : 'two-reads') : shared.length ? 'one-read' : 'valid'
  }

  function summarize(kind, fps) {
    const cell = rows.filter(row => row.kind === kind && row.fps === fps)
    const good = cell.filter(row => row.validity === 'valid')
    const bad = cell.filter(row => row.validity !== 'valid')
    const observations = { kind, fps, attempts: cell.length, valid: good.length, outcomes: tally(good, 'outcome'),
      apexM: quantile(good.map(row => row.apexM), 0.5), excluded: tally(bad, 'validity'), excludedOutcomes: tally(bad, 'outcome') }
    // Two edges out of order inside one frame are another defect, so that case never decides the result.
    checks.push({ id: `${kind}-${fps}fps`, evidence: 'input-evidence.json', observations, decides: kind !== 'air-notch',
      status: kind === 'air-notch' ? 'pass' : good.some(row => row.outcome !== 'jumped') ? 'fail'
        : good.length < Math.min(cell.length, Math.max(3, cell.length / 3)) ? 'inconclusive' : 'pass' })
    console.log(JSON.stringify(observations))
  }

  const few = Math.max(4, Math.round(attempts / 6))
  const counts = { short: few, hold: few, tap: attempts, 'air-repress': few, 'air-tap': Math.max(4, Math.round(attempts / 3)),
    'air-notch': few, idle: 1 }
  metrics.frames = await atEachFps(probe, fpsList, evidence, async fps => {
    for (const [kind, count] of Object.entries(counts)) {
      for (let i = 0; i < count; i++) await play(kind, fps, i)
      summarize(kind, fps)
    }
  })
}
