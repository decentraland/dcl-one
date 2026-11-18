// Glider scenario suites for the Unity recorder (Kata qnvx). Writes, next to this file:
//   scenarios-glide/   the current session (double jump and gliding on): reopen after closing (closing clip length vs
//                      glide length, glide cooldown), release around the end of the opening clip, glide speed limit
//                      per gait
//   scenarios-dj-off/  a separate launch with `--double-jump false`: the 9 files of double-jump/scenarios-dj-off
//                      (copied unchanged) + 3 more (buffer edge, running glide)
// README.txt in each folder: per scenario the expected Unity events from double-jump/unity-dj-sim.mjs (prop clips 0.333 /
// 0.283 s) and a robustness flag (the event sequence with every airborne press moved by -0.02 / +0.02 s).
//   node glider/gen-glide-scenarios.mjs        (from tooling/locomotion-lab)
import { copyFileSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sim } from '../double-jump/unity-dj-sim.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOCO = path.resolve(HERE, '..')
const r3 = (x) => Math.round(x * 1000) / 1000
const NONE = { fwd: 0, right: 0, walk: false, sprint: false }
const list = []
let seed = 3100
const outcome = (presses, h0, opt) => sim(presses, h0, opt).ev.filter((e) => e.e !== 'press')
const sig = (ev) => ev.map((e) => e.e).join(' ')

/** presses [[t, hold]] (the first on the ground); changes [[t, partial key state]] */
function add(suite, id, what, { presses, changes = [], h0 = 1, opt = {}, probe = false, tail = 1.2 }) {
  const ev = outcome(presses, h0, opt)
  const shift = (d) => sig(outcome(presses.map(([t, h], i) => [i === 0 ? t : r3(t + d), h]), h0, opt))
  const robust = shift(-0.02) === sig(ev) && shift(0.02) === sig(ev)
  const lastLand = [...ev].reverse().find((e) => e.e === 'land')?.t ?? 0
  const at = new Map()
  const put = (t, d) => at.set(r3(t), { ...(at.get(r3(t)) ?? {}), ...d })
  for (const [t, d] of changes) put(t, d)
  for (const [t, h] of presses) { put(t, { jump: true }); put(t + h, { jump: false }) }
  for (const [, h] of presses) if (h < 0.034) throw new Error(`${id}: press shorter than 2 frames`)
  for (let i = 1; i < presses.length; i++) {
    const [t0, h0p] = presses[i - 1]
    if (presses[i][0] < t0 + h0p + 0.034) throw new Error(`${id}: press within 2 frames of the previous release`)
  }
  const times = [...at.keys()].sort((a, b) => a - b)
  if (times[0] !== 0) times.unshift(0)
  let state = { ...NONE, jump: false }
  const events = times.map((t) => { state = { ...state, ...(at.get(t) ?? {}) }; return { t, ...state } })
  const duration = Math.ceil((Math.max(times.at(-1), lastLand) + tail) * 10) / 10
  if (duration > 7) throw new Error(`${id}: duration ${duration}`)
  const expect = ev.map((e) => `${e.e}@${r3(e.t).toFixed(2)}${e.y != null ? `/y${e.y.toFixed(2)}` : ''}`).join(' ')
  list.push({ suite, id, what, seed: ++seed, duration, events, expect, robust, probe })
}

// ---------- scenarios-glide (double jump on) ----------
// Base: ground tap at 0.3, air jump tap at 0.65 (spent), third press from 0.8 (in the hover: the prop opens once ready,
// 0.52 s after the air press, ~1.17 s) as dj-stand-3rd-hold-in-hover.
const G = 'scenarios-glide'
const base = [[0.3, 0.1], [0.65, 0.1]]
for (const rel of [1.65, 1.9, 2.15]) {
  add(G, `glide-reopen-hold-R${rel.toFixed(2)}`, `glide, release at ${rel} s (glided ~${(rel - 1.53).toFixed(2)} s), press again 0.05 s later and hold: closing clip length, then the prop reopens when the cooldown ends`,
    { presses: [...base, [0.8, r3(rel - 0.8)], [r3(rel + 0.05), 1.0]] })
}
for (const gap of [0.44, 0.49, 0.54]) {
  add(G, `glide-reopen-tap${gap.toFixed(2)}`, `glide, release at 1.65 s, tap (0.05 s) ${gap} s after the release: lost while closing or cooling down, opens the prop after`,
    { presses: [...base, [0.8, 0.85], [r3(1.65 + gap), 0.05]], probe: true })
}
for (const hold of [0.3, 0.4]) {
  add(G, `glide-3rd-hold${hold.toFixed(2)}`, `third press at 1.3 s in the fall held ${hold} s: released ${hold < 0.36 ? 'before' : 'after'} the prop is open (no clamp / a few clamped ticks)`,
    { presses: [...base, [1.3, hold]], probe: true })
}
const gaitGlide = (gait, keys, h0) => add(G, `glide-${gait}-W-hold`, `${gait} W, jump at 1.0 s, air jump at 1.35 s, third press at 1.5 s held 1.5 s: horizontal speed while opening (no limit) and gliding (6 m/s)`,
  { presses: [[1.0, 0.1], [1.35, 0.1], [1.5, 1.5]], changes: [[0, keys]], h0 })
gaitGlide('walk', { fwd: 1, walk: true }, 1)
gaitGlide('jog', { fwd: 1 }, 1)
gaitGlide('run', { fwd: 1, sprint: true }, 1.5)
add(G, 'glide-jog-W-release-keys', 'jog W, the same glide, W released at 2.3 s while gliding: the glide slows down without keys',
  { presses: [[1.0, 0.1], [1.35, 0.1], [1.5, 1.5]], changes: [[0, { fwd: 1 }], [2.3, { fwd: 0 }]] })

// ---------- scenarios-dj-off additions (relaunch with --double-jump false) ----------
const O = 'scenarios-dj-off'
const off = { doubleJump: false }
for (const d of [0.58, 0.61]) {
  add(O, `djoff-stand-tap-2nd${d.toFixed(2)}-tap`, `2nd tap ~${r3(0.74 - d).toFixed(2)} s before landing: at the edge of the 8-tick buffer while the prop opens`,
    { presses: [[0.3, 0.1], [r3(0.3 + d), 0.1]], opt: off, probe: true })
}
add(O, 'djoff-run-W-hold-2nd0.55-hold1.0', 'run W, jump at 1.0 s held 0.5 s, 2nd press at 1.55 s held 1.0 s: running glide without double jump (speed while opening and gliding)',
  { presses: [[1.0, 0.5], [1.55, 1.0]], changes: [[0, { fwd: 1, sprint: true }]], h0: 1.5, opt: off })

const COPIED = { [O]: readdirSync(path.join(LOCO, 'double-jump/scenarios-dj-off')).filter((f) => f.endsWith('.json')) }
for (const suite of [G, O]) {
  const dir = path.join(HERE, suite)
  mkdirSync(dir, { recursive: true })
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) unlinkSync(path.join(dir, f))
  const items = list.filter((s) => s.suite === suite)
  for (const s of items) {
    const ev = s.events.map((e) => `    { "t": ${e.t}, "fwd": ${e.fwd}, "right": ${e.right}, "walk": ${e.walk}, "sprint": ${e.sprint}, "jump": ${e.jump} }`)
    const text = `{\n  "format": 1,\n  "id": "${s.id}",\n  "seed": ${s.seed},\n  "fps": 60,\n  "camera_yaw": 0,\n  "settle": 1.0,\n  "duration": ${s.duration.toFixed(1)},\n  "events": [\n${ev.join(',\n')}\n  ]\n}\n`
    JSON.parse(text)
    writeFileSync(path.join(dir, `${s.id}.json`), text)
  }
  const copied = COPIED[suite] ?? []
  for (const f of copied) copyFileSync(path.join(LOCO, 'double-jump/scenarios-dj-off', f), path.join(dir, f))
  const w = Math.max(...items.map((s) => s.id.length), 36)
  const rows = items.map((s) => `${s.id.padEnd(w)} ${s.duration.toFixed(1)} ${s.robust ? 'ok   ' : 'EDGE '}${s.probe ? 'probe' : '     '}  ${s.what}\n${''.padEnd(w + 17)}expect (rules model): ${s.expect}`)
  const runs = items.length + copied.length
  writeFileSync(path.join(dir, 'README.txt'), `${suite}: ${runs} runs per repeat (${items.length} generated${copied.length ? `, ${copied.length} copied unchanged from double-jump/scenarios-dj-off (expectations in its README.txt)` : ''}), 60 fps
Generated by glider/gen-glide-scenarios.mjs; edit the generator, not the files. Kata qnvx.
${suite === O ? 'Unity launched with --double-jump false appended (trace headers: double_jump false, gliding true).' : 'Unity session as recorded so far (trace headers: double_jump true, gliding true).'}
Spawn 64,0,52 in scene 20,40 facing north (camera_yaw 0); run command: glider/run-unity.sh.

Columns: id, duration, robust (ok = the modelled events are the same with every airborne press moved by -0.02 and
+0.02 s; EDGE = they change, the recording decides), probe (deliberately near a boundary), what, expected events.
Expected events from double-jump/unity-dj-sim.mjs (vertical tick model of the Unity code: prop opening 0.333 s, closing
0.283 s, glide cooldown from the closed prop); times in seconds from scenario start, y = metres above the ground.
glide-open / gliding / glide-close = the prop opening / gliding / closing; land; jump = ground jump.

${rows.join('\n')}
`)
  console.log(`${suite}: ${items.length} generated + ${copied.length} copied`)
}
