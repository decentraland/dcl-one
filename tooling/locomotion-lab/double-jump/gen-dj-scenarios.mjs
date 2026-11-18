// Double-jump / airborne-press scenario suites for Unity Explorer (and later Bevy):
//   node gen-dj-scenarios.mjs
// writes, next to this file:
//   scenarios-dj/        main session: empty parcel -105,-141, double_jump + gliding ON (header flags), no spawn
//   scenarios-dj-ledge/  same session after MCP `teleport 77,-5`: walk off the 4.7 m ledge (spawn in README)
//   scenarios-dj-off/    separate launch with `--double-jump false` (gliding ON): what the current Bevy scene models
// Each folder gets README.txt with the expected Unity outcome per scenario from unity-dj-sim.mjs (vertical tick model,
// +-1 tick) and a robustness flag: the outcome's event sequence when every airborne press moves by -0.02 / +0.02 s.
// Format 1 (trace-format.md): events are the full key state at each change. Airborne presses are deliberate here,
// so the "one jump per airtime" rule of scenarios-jump does not apply.
import { copyFileSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sim } from './unity-dj-sim.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOCO = path.resolve(HERE, '..')
const r3 = (x) => Math.round(x * 1000) / 1000
const NONE = { fwd: 0, right: 0, walk: false, sprint: false }
const GAIT = { stand: {}, walk: { walk: true }, jog: {}, run: { sprint: true } }
const DIR = { W: { fwd: 1, right: 0 }, S: { fwd: -1, right: 0 }, D: { fwd: 0, right: 1 }, WD: { fwd: 1, right: 1 }, none: { fwd: 0, right: 0 } }
const move = (gait, dir) => ({ ...NONE, ...GAIT[gait], ...DIR[dir] })
const H0 = { stand: 1, walk: 1, jog: 1, run: 1.5 } // first-jump height (ApplyJump.GetJumpHeight at full gait speed)
const PS = 0.3 // standing first press
const PM = 1.0 // moving first press (steady speed)
const AFTER = 1.5

function makeSuite() {
  const list = []
  let seed = 2000
  const outcome = (presses, h0, opt) => sim(presses, h0, opt).ev.filter((e) => e.e !== 'press')
  const sig = (ev) => ev.map((e) => e.e).join(' ')
  /** presses: [[t, hold]], first one on the ground; changes: [[t, partial key state]] */
  const add = (suite, id, what, { gait = 'stand', changes = [], presses, fps = [60], opt = {}, probe = false, camera_yaw = 0, tail = AFTER }) => {
    const h0 = H0[gait]
    const ev = outcome(presses, h0, opt)
    const shift = (d) => sig(outcome(presses.map(([t, h], i) => [i === 0 ? t : r3(t + d), h]), h0, opt))
    const robust = shift(-0.02) === sig(ev) && shift(0.02) === sig(ev)
    const lastLand = [...ev].reverse().find((e) => e.e === 'land')?.t ?? 0
    const at = new Map()
    const put = (t, d) => at.set(r3(t), { ...(at.get(r3(t)) ?? {}), ...d })
    for (const [t, d] of changes) put(t, typeof d === 'function' ? d(lastLand) : d)
    for (const [t, h] of presses) { put(t, { jump: true }); put(t + h, { jump: false }) }
    const ps = presses.map(([t]) => t).sort((a, b) => a - b)
    for (const [t, h] of presses) if (h < 0.034) throw new Error(`${id}: press shorter than 2 frames`)
    for (let i = 1; i < presses.length; i++) {
      const [t0, h0p] = presses[i - 1]
      if (presses[i][0] < t0 + h0p + 0.034) throw new Error(`${id}: press ${presses[i][0]} within 2 frames of the previous release`)
    }
    const times = [...at.keys()].sort((a, b) => a - b)
    if (times[0] !== 0) times.unshift(0)
    let state = { ...NONE, jump: false }
    const events = times.map((t) => { state = { ...state, ...(at.get(t) ?? {}) }; return { t, ...state } })
    const duration = Math.ceil((Math.max(times.at(-1), lastLand, ps.at(-1) ?? 0) + tail) * 10) / 10
    if (duration > 7) throw new Error(`${id}: duration ${duration}`)
    const pretty = ev.map((e) => `${e.e}@${r3(e.t).toFixed(2)}${e.y != null ? `/y${e.y.toFixed(2)}` : ''}`).join(' ')
    for (const f of fps) list.push({ suite, id, what, fps: f, seed: ++seed, duration, events, camera_yaw, expect: pretty, robust, probe })
  }
  // ---------- main suite: scenarios-dj (double jump ON) ----------
  const M = 'scenarios-dj'
  // A. phase of the 2nd press, standing; first press tap 0.1 or held 0.5
  for (const [d, label] of [[0.14, 'rising, before the 0.3 s cooldown: ignored'], [0.20, 'near apex, before the cooldown: buffered until it ends'],
    [0.35, 'early fall'], [0.50, 'mid fall'], [0.65, 'late fall, ~0.09 s before landing (the S3 glider case)'], [0.70, 'very late fall, ~0.04 s before landing']]) {
    add(M, `dj-stand-tap-2nd${d.toFixed(2)}`, `stand, tap jump, 2nd tap ${d} s after the 1st press: ${label}`,
      { presses: [[PS, 0.1], [r3(PS + d), 0.1]], probe: d >= 0.65 || d <= 0.2 })
  }
  for (const [d, label] of [[0.55, 'early fall'], [0.75, 'mid fall'], [0.92, 'late fall']]) {
    add(M, `dj-stand-hold-2nd${d.toFixed(2)}`, `stand, jump held 0.5 s, 2nd tap ${d} s after the 1st press: ${label}`,
      { presses: [[PS, 0.5], [r3(PS + d), 0.1]], fps: d === 0.75 ? [30, 60, 144] : [60] })
  }
  add(M, 'dj-stand-hold0.3-2nd0.34', 'stand, jump held 0.3 s, 2nd tap at 0.34 s: still rising, cooldown passed: fires while rising',
    { presses: [[PS, 0.3], [r3(PS + 0.34), 0.1]], probe: true })
  // B. length of the 2nd press (held-jump boost on the air jump: x0.5 gravity for 0.5 s from the 2nd press, 0.2 s of it hover)
  for (const [h, tag] of [[0.1, 'tap'], [0.25, 'hold0.25'], [0.5, 'hold0.5'], [1.7, 'holdland']]) {
    add(M, `dj-stand-hold-2nd0.60-${tag}`, `stand, jump held 0.5 s, 2nd press at 0.6 s held ${h} s${tag === 'holdland' ? ' (through landing: no re-jump, no glide)' : ''}`,
      { presses: [[PS, 0.5], [r3(PS + 0.6), h]] })
  }
  // C. gaits: keep W through landing, release 0.7 s after it (impulse max(8, |v|) along the input at the air launch)
  for (const gait of ['walk', 'jog', 'run']) {
    add(M, `dj-${gait}-W-hold-2nd0.60`, `${gait} W, jump held 0.5 s, 2nd tap at 0.6 s, W held through landing`,
      { gait, presses: [[PM, 0.5], [r3(PM + 0.6), 0.1]], changes: [[0, move(gait, 'W')]], fps: gait === 'jog' ? [30, 60, 144] : [60] })
  }
  for (const gait of ['jog', 'run']) {
    add(M, `dj-${gait}-W-tap-2nd0.35`, `${gait} W, tap jump, 2nd tap at 0.35 s (around apex), W held through landing`,
      { gait, presses: [[PM, 0.1], [r3(PM + 0.35), 0.1]], changes: [[0, move(gait, 'W')]] })
  }
  add(M, 'dj-run-W-hold0.25-2nd0.32', 'run W, jump held 0.25 s, 2nd tap at 0.32 s (rising, cooldown just passed)',
    { gait: 'run', presses: [[PM, 0.25], [r3(PM + 0.32), 0.1]], changes: [[0, move('run', 'W')]], probe: true })
  // D. horizontal at the air jump (jog W, jump held 0.5 s, 2nd tap at 0.6 s; hover 0.6..0.8, launch ~0.82)
  const j2 = r3(PM + 0.6)
  add(M, 'dj-jog-W-release-before-2nd', 'jog W, every key released at 0.55 s, 2nd tap at 0.6 s: impulse along no input (stop?)',
    { gait: 'jog', presses: [[PM, 0.5], [j2, 0.1]], changes: [[0, move('jog', 'W')], [r3(PM + 0.55), NONE]] })
  add(M, 'dj-jog-W-release-in-hover', 'jog W, 2nd tap at 0.6 s, every key released at 0.7 s (during the hover)',
    { gait: 'jog', presses: [[PM, 0.5], [j2, 0.1]], changes: [[0, move('jog', 'W')], [r3(PM + 0.7), NONE]] })
  add(M, 'dj-jog-W-to-S-at-2nd', 'jog W, switch to S together with the 2nd tap at 0.6 s: reversal at the air launch',
    { gait: 'jog', presses: [[PM, 0.5], [j2, 0.1]], changes: [[0, move('jog', 'W')], [j2, move('jog', 'S')]] })
  add(M, 'dj-jog-W-to-D-in-hover', 'jog W, 2nd tap at 0.6 s, switch to D at 0.7 s (hover): impulse along D at the launch',
    { gait: 'jog', presses: [[PM, 0.5], [j2, 0.1]], changes: [[0, move('jog', 'W')], [r3(PM + 0.7), move('jog', 'D')]] })
  add(M, 'dj-jog-W-to-WD-at-2nd', 'jog W, switch to WD with the 2nd tap: diagonal impulse',
    { gait: 'jog', presses: [[PM, 0.5], [j2, 0.1]], changes: [[0, move('jog', 'W')], [j2, move('jog', 'WD')]] })
  add(M, 'dj-run-W-to-jog-at-2nd', 'run W, sprint released with the 2nd tap: impulse max(8, current speed)',
    { gait: 'run', presses: [[PM, 0.5], [j2, 0.1]], changes: [[0, move('run', 'W')], [j2, move('jog', 'W')]] })
  add(M, 'dj-stand-W-in-hover', 'stand, jump held 0.5 s, 2nd tap at 0.6 s, jog W pressed at 0.7 s (hover): 8 m/s from rest',
    { presses: [[PS, 0.5], [r3(PS + 0.6), 0.1]], changes: [[r3(PS + 0.7), move('jog', 'W')]] })
  // E. extra presses after the air jump (stand, tap jump, 2nd tap at 0.35 s: hover 0.36..0.58, launch y ~1.2, apex ~3.2)
  const p2 = r3(PS + 0.35)
  add(M, 'dj-stand-3rd-tap-early', '3rd tap 0.3 s after the 2nd (before JumpToGlideTimeInterval 0.5 s): ignored',
    { presses: [[PS, 0.1], [p2, 0.1], [r3(PS + 0.65), 0.1]] })
  add(M, 'dj-stand-3rd-tap-late', '3rd tap 0.5 s after the 2nd: glider prop opens (no physics unless still held when Gliding)',
    { presses: [[PS, 0.1], [p2, 0.1], [r3(PS + 0.85), 0.1]], probe: true })
  add(M, 'dj-stand-3rd-hold', '3rd press held 1.5 s from 1.0 s: glide',
    { presses: [[PS, 0.1], [p2, 0.1], [r3(PS + 1.0), 1.5]] })
  add(M, 'dj-stand-3rd-hold-in-hover', '3rd press during the hover, held 1.5 s: glide once ready (0.5 s after the 2nd)',
    { presses: [[PS, 0.1], [p2, 0.1], [r3(PS + 0.5), 1.5]] })
  add(M, 'dj-stand-3rd-tap-in-hover', '3rd tap during the hover: ignored',
    { presses: [[PS, 0.1], [p2, 0.1], [r3(PS + 0.5), 0.05]] })
  add(M, 'dj-stand-mash', 'taps 0.05 s long every 0.12 s from 0.35 s to 0.83 s: one air jump only (prop may open on the last)',
    { presses: [[PS, 0.1], ...[0.35, 0.47, 0.59, 0.71, 0.83].map((d) => [r3(PS + d), 0.05])], probe: true })
  // F. a press shortly before landing once the air jump is spent (landing ~1.66 s after the 1st press)
  for (const [m, d] of [[0.20, 1.46], [0.12, 1.54], [0.08, 1.58], [0.04, 1.62], [0.02, 1.64]]) {
    add(M, `dj-land-tap-m${m.toFixed(2)}`, `air jump spent, 3rd tap ~${m} s before landing: buffered ground jump (<= 0.16 s) and/or glider prop`,
      { presses: [[PS, 0.1], [p2, 0.1], [r3(PS + d), 0.05]], probe: true })
  }
  for (const [m, d] of [[0.12, 1.54], [0.04, 1.62]]) {
    add(M, `dj-land-hold-m${m.toFixed(2)}`, `air jump spent, 3rd press ~${m} s before landing held 0.5 s`,
      { presses: [[PS, 0.1], [p2, 0.1], [r3(PS + d), 0.5]], probe: true })
  }
  // G. glider task: air jump spent, 3rd press held 1.5 s at a height in the fall (stand, held jump, 2nd tap at 0.55 s:
  //    launch y ~1.8, apex ~3.8, landing ~1.92 s after the 1st press without a glide)
  for (const [y, d] of [[3.4, 1.3], [2.3, 1.6], [1.1, 1.8], [0.6, 1.85], [0.4, 1.875], [0.2, 1.895]]) {
    add(M, `dj-glide-at-y${y}`, `air jump spent, 3rd press held 1.5 s at ~${y} m in the fall (glider open height, buffer below 0.2 m)`,
      { presses: [[PS, 0.5], [r3(PS + 0.55), 0.1], [r3(PS + d), 1.5]], probe: y < 1 })
  }

  // ---------- ledge suite: scenarios-dj-ledge (77,-5 longBase, 4.7 m drop; spawn 10,4.7,14,180, facing south) ----------
  const L = 'scenarios-dj-ledge'
  const LEDGE = { ledge: { leave: 0.38, h: 4.7 } } // leave time is a guess (jog from rest, ~1 m + capsule radius); dj-ledge-walkoff measures it
  const jogS = { ...NONE, fwd: 1 } // camera_yaw 180: forward = south, off the z = 13 edge (~1 m ahead)
  add(L, 'dj-ledge-walkoff', 'jog off the ledge, no press: when does the fall start (leave time for the others)', { changes: [[0, jogS], [1.0, NONE]], presses: [], camera_yaw: 180, opt: LEDGE })
  for (const t of [0.35, 0.45, 0.55, 0.65]) {
    add(L, `dj-ledge-press${t.toFixed(2)}`, `jog off the ledge, tap at ${t} s: coyote ground jump if within 8 ticks of leaving, else an air jump`,
      { changes: [[0, jogS], [1.0, NONE]], presses: [[t, 0.1]], camera_yaw: 180, opt: LEDGE, probe: true })
  }
  add(L, 'dj-ledge-press0.90', 'jog off the ledge, tap at 0.9 s (falling, coyote gone): air jump (JumpCount forced to 1)',
    { changes: [[0, jogS], [1.0, NONE]], presses: [[0.9, 0.1]], camera_yaw: 180, opt: LEDGE })
  add(L, 'dj-ledge-press0.90-1.50', 'jog off, taps at 0.9 s and 1.5 s: the second is past the air jump (ignored / prop)',
    { changes: [[0, jogS], [1.0, NONE]], presses: [[0.9, 0.1], [1.5, 0.1]], camera_yaw: 180, opt: LEDGE })
  add(L, 'dj-ledge-press0.45-1.00', 'jog off, taps at 0.45 s and 1.0 s: coyote jump then air jump?',
    { changes: [[0, jogS], [1.0, NONE]], presses: [[0.45, 0.1], [1.0, 0.1]], camera_yaw: 180, opt: LEDGE, probe: true })

  // ---------- double jump OFF: scenarios-dj-off (relaunch with --double-jump false) ----------
  const O = 'scenarios-dj-off'
  const off = { doubleJump: false }
  add(O, 'djoff-stand-tap-2nd0.14', 'stand, tap jump, 2nd tap at 0.14 s (rising, glide not ready): nothing', { presses: [[PS, 0.1], [r3(PS + 0.14), 0.1]], opt: off })
  add(O, 'djoff-stand-tap-2nd0.45-tap', '2nd tap at 0.45 s (falling, ready): prop opens, no clamp', { presses: [[PS, 0.1], [r3(PS + 0.45), 0.1]], opt: off, probe: true })
  add(O, 'djoff-stand-hold-2nd0.55-hold1.0', 'stand, jump held 0.5 s, 2nd press at 0.55 s held 1.0 s: glide from ~1.8 m', { presses: [[PS, 0.5], [r3(PS + 0.55), 1.0]], opt: off })
  add(O, 'djoff-stand-hold0.3-2nd0.34-hold1.0', 'jump held 0.3 s, 2nd press at 0.34 s (rising) held 1.0 s: glide when ready (0.5 s)', { presses: [[PS, 0.3], [r3(PS + 0.34), 1.0]], opt: off })
  for (const [d, m] of [[0.65, 0.09], [0.70, 0.04]]) {
    add(O, `djoff-stand-tap-2nd${d.toFixed(2)}-tap`, `2nd tap ~${m} s before landing: buffered jump on landing (+ prop?) — the S3 glider case`, { presses: [[PS, 0.1], [r3(PS + d), 0.1]], opt: off, probe: true })
  }
  add(O, 'djoff-stand-tap-2nd0.65-hold0.5', '2nd press ~0.09 s before landing held 0.5 s', { presses: [[PS, 0.1], [r3(PS + 0.65), 0.5]], opt: off, probe: true })
  add(O, 'djoff-stand-tap-2nd0.50-tap', '2nd tap 0.24 s before landing (outside the buffer)', { presses: [[PS, 0.1], [r3(PS + 0.5), 0.1]], opt: off })
  return list
}

// the gait scenarios above need "release 0.7 s after landing": patch their changes from the simulated landing
function finish(list) {
  for (const s of list) {
    if (!/^dj-(walk|jog|run)-W-(hold|tap)-2nd/.test(s.id)) continue
    const land = +(s.expect.match(/land@([\d.]+)(?![\s\S]*land@)/)?.[1] ?? 0)
    const rel = Math.round((land + 0.7) * 1000) / 1000
    const last = s.events.at(-1)
    if (rel > last.t) s.events.push({ ...last, t: rel, fwd: 0, right: 0, walk: false, sprint: false })
    s.duration = Math.ceil((rel + AFTER) * 10) / 10
  }
  return list
}

const list = finish(makeSuite())
const KATA_1SX4 = ['jump-jog-W-hop3-tap', 'jump-walk-W-land-release-on-unity', 'jump-jog-W-land-release-on-unity',
  'jump-run-W-land-release-on-unity', 'jump-jog-W-holdland-release-on-unity']
for (const suite of ['scenarios-dj', 'scenarios-dj-ledge', 'scenarios-dj-off']) {
  const dir = path.join(HERE, suite)
  mkdirSync(dir, { recursive: true })
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) unlinkSync(path.join(dir, f))
  const items = list.filter((s) => s.suite === suite)
  const multi = new Set(items.filter((s) => items.filter((o) => o.id === s.id).length > 1).map((s) => s.id))
  for (const s of items) {
    const ev = s.events.map((e) => `    { "t": ${e.t}, "fwd": ${e.fwd}, "right": ${e.right}, "walk": ${e.walk}, "sprint": ${e.sprint}, "jump": ${e.jump} }`)
    const text = `{\n  "format": 1,\n  "id": "${s.id}",\n  "seed": ${s.seed},\n  "fps": ${s.fps},\n  "camera_yaw": ${s.camera_yaw},\n  "settle": 1.0,\n  "duration": ${s.duration.toFixed(1)},\n  "events": [\n${ev.join(',\n')}\n  ]\n}\n`
    JSON.parse(text)
    writeFileSync(path.join(dir, multi.has(s.id) ? `${s.id}__fps${s.fps}.json` : `${s.id}.json`), text)
  }
  const extra = []
  if (suite === 'scenarios-dj') {
    for (const id of KATA_1SX4) { copyFileSync(path.join(LOCO, 'scenarios-jump', `${id}.json`), path.join(dir, `${id}.json`)); extra.push(id) }
  }
  if (suite !== 'scenarios-dj-ledge') {
    copyFileSync(path.join(LOCO, 'stages/_pending-glider/scenarios/jump-stand-buffer.json'), path.join(dir, 'jump-stand-buffer.json'))
    extra.push('jump-stand-buffer')
  }
  const w = Math.max(...items.map((s) => s.id.length), 30)
  const rows = items.map((s) => `${s.id.padEnd(w)} ${String(s.fps).padStart(3)} ${s.duration.toFixed(1)} ${s.robust ? 'ok   ' : 'EDGE '}${s.probe ? 'probe' : '     '}  ${s.what}\n${''.padEnd(w + 21)}expect (Unity model): ${s.expect}`)
  const runs = items.length + extra.length
  const secs = items.reduce((a, s) => a + s.duration + 1.0 + 0.5, 0) + extra.length * 6
  writeFileSync(path.join(dir, 'README.txt'), `${suite}: ${runs} runs per repeat (${items.length} generated + ${extra.length} copied: ${extra.join(', ') || '-'})
Generated by double-jump/gen-dj-scenarios.mjs; edit the generator, not the files. Plan: double-jump/PLAN.md.
About ${Math.round(secs / 60 * 10) / 10} min per repeat of scenario time plus spawn/settle overhead (~1.5 s/run).

Columns: id, fps, duration, robust (ok = the modelled outcome is the same with every airborne press moved by -0.02 and
+0.02 s; EDGE = it changes, the recording decides), probe (deliberately near a boundary), what, expected Unity outcome.
Expected outcomes come from unity-dj-sim.mjs (vertical tick model of the Unity code; times are seconds from scenario
start, y = metres above ground; glide opening->gliding uses a guessed 0.25 s prop clip, so glide times are rough).
Events: jump = ground jump, air-jump-press = air jump armed (hover starts next tick), air-launch = air jump fires,
air-jump-cancelled = landing cleared a pending air jump (press lost), glide-open/gliding/glide-close = GlideState.

${rows.join('\n')}
`)
  console.log(`${suite}: ${runs} runs (${items.filter((s) => !s.robust).length} EDGE)`)
}
