const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Writes the jump scenario suite: node gen-jump-scenarios.mjs  ->  ../scenarios-jump/*.json + README.txt
// Each scenario is a timeline of key changes; the state accumulates, so an event lists every key.
// Rules (see README.txt): one jump per airtime, >= 0.6 s between presses, camera_yaw 0, settle 1.0,
// >= 1.5 s after the last input change and after the estimated landing, ~6 s at most.
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'

const OUT = LAB + '/scenarios-jump'
// Estimated airtimes (s), measured on Bevy web at 60 fps (traces/bevy-jump-smoke, traces/bevy-jump-calib). The jump
// is variable-height: a key held >= 0.5 s gives the full jump (AIR_FULL); a 0.1 s tap gives a lower one whose
// airtime moves with frame timing (0.38-0.62 s jog). So landing-timed, in-air and hop scenarios use full jumps.
// Other clients may differ; the analyzer reports the real landT per trace.
// Press to landing, takeoff latency included (0-0.05 s). Measured full jumps: stand 0.99-1.07, walk 0.99-1.01,
// jog 0.92-1.0, sprint 1.13-1.2; taps: stand 0.58, walk 0.64, jog 0.56-0.66, sprint 0.68-0.86.
const AIR_TAP = { stand: 0.6, walk: 0.65, jog: 0.65, run: 0.8 }
const AIR_FULL = { stand: 1.0, walk: 1.0, jog: 1.0, run: 1.15 }
// Unity Explorer (traces/unity-jump, 60 fps, 2 repeats) lands later: press to landing, full 1.04-1.10 (run 1.22-1.28),
// tap 0.75-0.79 (run 0.77-0.90). Its 0.1 s tap is not frame-timing dependent (1.27-1.34 m jog). UNITY_LAND is the
// typical landing (for the Unity-timed "on landing" variants), UNITY_AIR_MAX the latest one: a press must not come
// before it (Unity has double jump on: an airborne press would be an air jump, or a buffered jump within 0.16 s).
const UNITY_LAND = { full: { stand: 1.075, walk: 1.075, jog: 1.065, run: 1.25 }, tap: { stand: 0.775, walk: 0.775, jog: 0.77, run: 0.88 } }
const UNITY_AIR_MAX = { full: { stand: 1.1, walk: 1.09, jog: 1.09, run: 1.29 }, tap: { stand: 0.79, walk: 0.79, jog: 0.79, run: 0.9 } }
const MIN_REPRESS = 0.05 // a re-press comes at least this long (3 frames at 60 fps) after the latest landing of either client
const REPRESS = 0.2 // re-press this long after the estimated landing: covers the measured spread
const FULL = 0.5 // jump held this long gives the full jump
const AFTER = 1.5 // recorded after the last input change and after landing
const TAKEOFF = 1.0 // moving takeoffs: steady speed reached (jog ~0.3 s, sprint ~0.5 s)
const STAND_TAKEOFF = 0.3
const TAP = 0.1

const GAIT = { stand: {}, walk: { walk: true }, jog: {}, run: { sprint: true } }
const DIR = {
  W: { fwd: 1, right: 0 }, S: { fwd: -1, right: 0 }, D: { fwd: 0, right: 1 }, A: { fwd: 0, right: -1 },
  WD: { fwd: 1, right: 1 }, WA: { fwd: 1, right: -1 }, SD: { fwd: -1, right: 1 }, SA: { fwd: -1, right: -1 },
  none: { fwd: 0, right: 0 },
}
const NONE = { fwd: 0, right: 0, walk: false, sprint: false }
const r1 = (x) => Math.round(x * 1000) / 1000
const move = (gait, dir) => ({ ...NONE, ...GAIT[gait], ...DIR[dir] })

const list = []
let seed = 100
/** id, what it tests, changes [[t, partial state]], presses [[t, holdSeconds]], air: the Bevy airtime estimate,
 *  airMax: the latest press-to-landing of either client (defaults to air) */
function add(id, what, changes, presses, air, airMax = air) {
  const at = new Map()
  const put = (t, delta) => at.set(r1(t), { ...(at.get(r1(t)) ?? {}), ...delta })
  for (const [t, d] of changes) put(t, d)
  for (const [t, hold] of presses) { put(t, { jump: true }); put(t + hold, { jump: false }) }
  const times = [...at.keys()].sort((a, b) => a - b)
  if (times[0] !== 0) times.unshift(0)
  let state = { ...NONE, jump: false }
  const events = times.map((t) => {
    state = { ...state, ...(at.get(t) ?? {}) }
    return { t, fwd: state.fwd, right: state.right, walk: state.walk, sprint: state.sprint, jump: state.jump }
  })
  // rules: presses >= 0.6 s apart, never while airborne (estimate)
  const ps = presses.map(([t]) => t).sort((a, b) => a - b)
  for (let i = 1; i < ps.length; i++) {
    if (ps[i] - ps[i - 1] < 0.6 - 1e-9) throw new Error(`${id}: presses ${ps[i - 1]} and ${ps[i]} under 0.6 s apart`)
    if (ps[i] < ps[i - 1] + air) throw new Error(`${id}: press at ${ps[i]} before the estimated landing ${ps[i - 1] + air}`)
    if (ps[i] < ps[i - 1] + airMax + MIN_REPRESS - 1e-9) throw new Error(`${id}: press at ${ps[i]} within ${MIN_REPRESS} s of the latest landing ${r1(ps[i - 1] + airMax)} (Unity)`)
  }
  const lastChange = times.at(-1)
  const lastLand = ps.length ? ps.at(-1) + air : 0
  const duration = Math.ceil((Math.max(lastChange, lastLand) + AFTER) * 10) / 10
  if (duration > 6.5) throw new Error(`${id}: duration ${duration}`)
  list.push({ format: 1, id, seed: ++seed, fps: 60, camera_yaw: 0, settle: 1.0, duration, events, what })
}

const T = TAKEOFF
const LAND = (gait, air, t = T) => r1(t + air[gait])

// A. takeoff gait x press length, forward (standing: no keys), keep moving through landing
for (const gait of ['stand', 'walk', 'jog', 'run']) {
  const t = gait === 'stand' ? STAND_TAKEOFF : T
  const dir = gait === 'stand' ? '' : '-W'
  const keep = (air) => (gait === 'stand' ? [] : [[0, move(gait, 'W')], [LAND(gait, air) + 0.7, NONE]])
  const what = gait === 'stand' ? 'standing jump' : `${gait} forward, keep moving through landing, release 0.7 s after`
  add(`jump-${gait}${dir}-tap${TAP}`, `${what}; jump tap ${TAP} s (low jump, frame-timing dependent)`, keep(AIR_TAP),
    [[t, TAP]], AIR_TAP[gait])
  add(`jump-${gait}${dir}-hold${FULL}`, `${what}; jump held ${FULL} s (full jump)`, keep(AIR_FULL), [[t, FULL]], AIR_FULL[gait])
  add(`jump-${gait}${dir}-holdland`, `${what}; jump held until 0.3 s past the estimated landing: does a held key re-jump?`,
    keep(AIR_FULL), [[t, AIR_FULL[gait] + 0.3]], AIR_FULL[gait])
}

// B. direction at takeoff, tap
for (const [gait, dirs] of [['walk', ['D']], ['jog', ['S', 'D', 'A', 'WD', 'SA']], ['run', ['S', 'D', 'WD']]]) {
  for (const dir of dirs) {
    add(`jump-${gait}-${dir}-tap${TAP}`, `${gait} ${dir} at takeoff, keep moving through landing; jump tap`,
      [[0, move(gait, dir)], [LAND(gait, AIR_TAP) + 0.7, NONE]], [[T, TAP]], AIR_TAP[gait])
  }
}

// C. in-air changes, 0.3 s after the press of a full jump
const MID = T + 0.3
for (const gait of ['jog', 'run']) {
  add(`jump-${gait}-W-air-release`, `${gait} W, full jump, release every key 0.3 s after the press (mid-air)`,
    [[0, move(gait, 'W')], [MID, NONE]], [[T, FULL]], AIR_FULL[gait])
  add(`jump-${gait}-W-air-reverse-S`, `${gait} W, full jump, reverse to S mid-air, hold through landing`,
    [[0, move(gait, 'W')], [MID, move(gait, 'S')], [LAND(gait, AIR_FULL) + 0.7, NONE]], [[T, FULL]], AIR_FULL[gait])
  add(`jump-${gait}-W-air-turn-D`, `${gait} W, full jump, turn 90 deg to D mid-air, hold through landing`,
    [[0, move(gait, 'W')], [MID, move(gait, 'D')], [LAND(gait, AIR_FULL) + 0.7, NONE]], [[T, FULL]], AIR_FULL[gait])
}
add('jump-run-W-air-sprint-off', 'sprint W, full jump, release sprint mid-air (sprint to jog), hold W through landing',
  [[0, move('run', 'W')], [MID, move('jog', 'W')], [LAND('run', AIR_FULL) + 0.7, NONE]], [[T, FULL]], AIR_FULL.run)
add('jump-jog-W-air-sprint-on', 'jog W, full jump, press sprint mid-air (jog to sprint), hold through landing',
  [[0, move('jog', 'W')], [MID, move('run', 'W')], [LAND('jog', AIR_FULL) + 0.7, NONE]], [[T, FULL]], AIR_FULL.jog)
add('jump-walk-W-air-walk-off', 'walk W, full jump, release walk mid-air (walk to jog), hold W through landing',
  [[0, move('walk', 'W')], [MID, move('jog', 'W')], [LAND('walk', AIR_FULL) + 0.7, NONE]], [[T, FULL]], AIR_FULL.walk)

// D. landing after a full jump: release just before (-0.15 s) or on the estimated landing (keep moving is in A)
for (const gait of ['walk', 'jog', 'run']) {
  if (gait !== 'walk') {
    add(`jump-${gait}-W-land-release-before`, `${gait} W, full jump, release every key 0.15 s before the estimated landing`,
      [[0, move(gait, 'W')], [LAND(gait, AIR_FULL) - 0.15, NONE]], [[T, FULL]], AIR_FULL[gait])
  }
  add(`jump-${gait}-W-land-release-on`, `${gait} W, full jump, release every key at the estimated landing`,
    [[0, move(gait, 'W')], [LAND(gait, AIR_FULL), NONE]], [[T, FULL]], AIR_FULL[gait])
}
add('jump-jog-W-holdland-release-on', 'jog W, jump held until the estimated landing, then every key released at once',
  [[0, move('jog', 'W')], [LAND('jog', AIR_FULL), NONE]], [[T, AIR_FULL.jog]], AIR_FULL.jog)

// E. direction change at takeoff: same frame as the press, and 0.1 s before (tap)
for (const [gait, from, to] of [['jog', 'W', 'D'], ['run', 'W', 'S'], ['run', 'W', 'D'], ['jog', 'W', 'WD']]) {
  for (const [label, dt] of [['atpress', 0], ['pre0.1', 0.1]]) {
    if (gait === 'jog' && to === 'WD' && label === 'pre0.1') continue
    add(`jump-${gait}-${from}-to-${to}-${label}`,
      `${gait} ${from}, switch to ${to} ${dt ? `${dt} s before` : 'in the same frame as'} the jump press (tap), hold through landing`,
      [[0, move(gait, from)], [T - dt, move(gait, to)], [LAND(gait, AIR_TAP) + 0.7, NONE]], [[T, TAP]], AIR_TAP[gait])
  }
}

// F. jump (tap) right after starting to move from rest, and right after stopping
for (const gait of ['walk', 'jog', 'run']) {
  for (const after of gait === 'walk' ? [0.05] : [0.05, 0.2]) {
    add(`jump-${gait}-start-${after}`, `from rest: ${gait} W at 0, jump tap ${after} s after the key down, hold W through landing`,
      [[0, move(gait, 'W')], [r1(after + AIR_TAP[gait] + 0.7), NONE]], [[after, TAP]], AIR_TAP[gait])
  }
}
for (const gait of ['jog', 'run']) {
  for (const after of [0, 0.1]) {
    add(`jump-${gait}-stop-${after}`, `${gait} W, release every key at ${T} s, jump tap ${after} s after the release`,
      [[0, move(gait, 'W')], [T, NONE]], [[T + after, TAP]], AIR_TAP[gait])
  }
}

// G. consecutive jumps, re-pressed 0.1 s after the estimated landing
for (const gait of ['jog', 'run']) {
  const gap = AIR_FULL[gait] + REPRESS
  for (const n of [2, 3]) {
    const t0 = n === 3 ? 0.5 : T
    const presses = Array.from({ length: n }, (_, i) => [r1(t0 + i * gap), FULL])
    add(`jump-${gait}-W-hop${n}`, `${gait} W, ${n} full jumps, each re-pressed ${REPRESS} s after the estimated landing; release 0.3 s after the last landing`,
      [[0, move(gait, 'W')], [r1(presses.at(-1)[0] + AIR_FULL[gait] + 0.3), NONE]], presses, AIR_FULL[gait], UNITY_AIR_MAX.full[gait])
  }
  // taps land up to ~0.75 s (Bevy) / ~0.79 s (Unity) after the press for jog, ~0.81 / ~0.90 s for sprint:
  // re-press 0.9 / 1.0 s apart (0.8 s for jog re-pressed Unity only 0.02-0.05 s after its landing)
  const tapGap = gait === 'jog' ? 0.9 : 1.0
  const taps = Array.from({ length: 3 }, (_, i) => [r1(0.6 + i * tapGap), TAP])
  add(`jump-${gait}-W-hop3-tap`, `${gait} W, 3 tap jumps ${tapGap} s apart (re-press shortly after landing); release 0.5 s after the last landing`,
    [[0, move(gait, 'W')], [r1(taps.at(-1)[0] + AIR_TAP[gait] + 0.5), NONE]], taps, AIR_TAP[gait], UNITY_AIR_MAX.tap[gait])
}
add('jump-stand-hop2', `standing, 2 full jumps, the second re-pressed ${REPRESS} s after the estimated landing`,
  [], [[STAND_TAKEOFF, FULL], [r1(STAND_TAKEOFF + AIR_FULL.stand + REPRESS), FULL]], AIR_FULL.stand, UNITY_AIR_MAX.full.stand)

// H. standing full jump, then move while airborne
for (const [gait, dir] of [['jog', 'W'], ['run', 'W'], ['jog', 'D']]) {
  const mid = STAND_TAKEOFF + 0.2
  add(`jump-stand-then-${gait}-${dir}-air`, `standing full jump, ${gait} ${dir} pressed 0.2 s after the press (airborne), held 0.7 s past the estimated landing`,
    [[mid, move(gait, dir)], [r1(STAND_TAKEOFF + AIR_FULL.stand + 0.7), NONE]], [[STAND_TAKEOFF, FULL]], AIR_FULL.stand)
}

// I. "On the landing" timed for Unity Explorer. The D scenarios above release at Bevy's landing, which is 0.07-0.10 s
// before Unity's (there they repeat "release before"). One time cannot sit on both landings, so these variants
// release at Unity's typical landing (Bevy then releases 0.05-0.1 s after its own). Appended to keep earlier seeds.
for (const gait of ['walk', 'jog', 'run']) {
  const land = r1(T + UNITY_LAND.full[gait])
  add(`jump-${gait}-W-land-release-on-unity`, `${gait} W, full jump, release every key at Unity's estimated landing`,
    [[0, move(gait, 'W')], [land, NONE]], [[T, FULL]], AIR_FULL[gait], UNITY_AIR_MAX.full[gait])
}
add('jump-jog-W-holdland-release-on-unity', "jog W, jump held until Unity's estimated landing, then every key released at once",
  [[0, move('jog', 'W')], [r1(T + UNITY_LAND.full.jog), NONE]], [[T, r1(UNITY_LAND.full.jog)]], AIR_FULL.jog, UNITY_AIR_MAX.full.jog)

mkdirSync(OUT, { recursive: true })
for (const f of readdirSync(OUT).filter((f) => f.endsWith('.json'))) unlinkSync(path.join(OUT, f))
const ids = new Set()
for (const { what, ...s } of list) {
  if (ids.has(s.id)) throw new Error(`duplicate id ${s.id}`)
  ids.add(s.id)
  const ev = s.events.map((e) => `    { "t": ${e.t.toFixed(Math.max(1, (String(e.t).split('.')[1] ?? '').length))}, "fwd": ${e.fwd}, "right": ${e.right}, "walk": ${e.walk}, "sprint": ${e.sprint}, "jump": ${e.jump} }`)
  const text = `{
  "format": 1,
  "id": "${s.id}",
  "seed": ${s.seed},
  "fps": 60,
  "camera_yaw": 0,
  "settle": 1.0,
  "duration": ${s.duration.toFixed(1)},
  "events": [
${ev.join(',\n')}
  ]
}
`
  JSON.parse(text)
  writeFileSync(path.join(OUT, `${s.id}.json`), text)
}
const w = Math.max(...list.map((s) => s.id.length))
const readme = `Jump scenarios (format 1, one file each). Generated by bevy-drive/gen-jump-scenarios.mjs; edit the
generator, not the files.

Run (Bevy web):  node bevy-drive/suite.mjs --scenarios scenarios-jump [--only <id-substring>] --fps 60 ...
Analyze:         node bevy-drive/analyze.mjs traces/<dir>

Rules: one jump per airtime (never pressed again while airborne), >= 0.6 s between presses, camera_yaw 0,
settle 1.0, recorded >= ${AFTER} s after the last input change and after the estimated landing, <= ~6 s.
"jump" is the held state of the jump key (step function); a tap is jump true then false 0.1 s later.
Gaits: walk = walk modifier, jog = no modifier, run = sprint modifier; stand = no movement key.
Moving takeoffs press jump at t = ${T} s (steady speed), standing ones at t = ${STAND_TAKEOFF} s.
Bevy has a variable-height jump: held >= ${FULL} s gives the full jump, a ${TAP} s tap a lower one whose airtime
moves with frame timing. So landing-timed, in-air, hop and standing-then-move scenarios use full jumps (held ${FULL} s).
Landing-relative times use airtimes measured on Bevy web at 60 fps: tap ${JSON.stringify(AIR_TAP)},
full ${JSON.stringify(AIR_FULL)} (s). Unity Explorer lands later (press to landing, typical: tap
${JSON.stringify(UNITY_LAND.tap)}, full ${JSON.stringify(UNITY_LAND.full)}). Re-presses come >= ${MIN_REPRESS} s after the
later landing of the two clients. "release-on" scenarios release at Bevy's landing; their "-unity" variants at Unity's.
Check the analyzer's landT per trace.

${'id'.padEnd(w)}  dur  what it tests
${list.map((s) => `${s.id.padEnd(w)}  ${s.duration.toFixed(1)}  ${s.what}`).join('\n')}

${list.length} scenarios.
`
writeFileSync(path.join(OUT, 'README.txt'), readme)
console.log(`${list.length} scenarios -> ${OUT}`)
