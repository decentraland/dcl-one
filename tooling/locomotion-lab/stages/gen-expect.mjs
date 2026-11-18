const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Build the staged real-client suites (stage folders: scenarios/ + expect.json) from the harness prediction
// for the in-tree movement scene, and report how far the prediction moved since the last real-client run.
//
//   node stages/gen-expect.mjs [--engine-sha <sha>] [--diff] [--x 10]
//
// Inputs (refresh them first, from tooling/locomotion-lab; see stages/README.txt "Prediction step"):
//   stages/_pred/horizontal.json   harness/run.ts  --modes bevy --no-validate --json ...
//   stages/_pred/jump.json         harness/jump.ts --scenes <in-tree src> --modes bevy --json ...
//   stages/_pred/buffer.json       harness/candidates/scratch-tools/buffer-pred.ts (synthetic; informational, no stage reads it)
//   stages/_pred/jump-sweep.json   harness/candidates/scratch-tools/jump-sweep.ts --scenes <in-tree src> --traces <an S3 run>
//                                  --with-profiles --json ... (S3 ranges + jump replay; without it, the point checks)
//   stages/_pred/cpu.json          harness/candidates/scratch-tools/cpu-bench.ts --baseline stages/_pred/cpu-baseline.json (--diff only)
//   stages/_pred/dj-sweep.json     harness/candidates/scratch-tools/dj-stage.ts sweep --scene <in-tree src> --ids <DJ files>
//                                  --traces <an S3 run> --unity traces/unity-dj/unity,traces/unity-2040/dj/unity ... (S3-dj-60; README section 3)
// --dj-ids: print the S3-dj-60 scenario files (comma separated) for the dj-stage.ts sweep, and exit
// --diff: do not write; compare the new prediction with each stage's last real-client run (<stage>/last-run.json,
//   written by stage.mjs) and list the stages whose predicted metrics moved by more than X % (default 10) or
//   more than the metric's floor (0.05 m, 0.02 s, 0.1 m/s), or whose discrete counts changed.
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, copyFileSync, readdirSync, statSync } from 'node:fs'
import { execSync } from 'node:child_process'
import path from 'node:path'

const ROOT = LAB
const ST = path.join(ROOT, 'stages')
const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d }
const DIFF = argv.includes('--diff')
const X = Number(opt('--x', '10')) / 100
const ENGINE_SHA = opt('--engine-sha', execSync('git -C ' + REPO + ' rev-parse --short=9 HEAD').toString().trim())
const URL = 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=-105,-141'
  + '&portables=http%3A%2F%2Flocalhost%3A8010'

const hz = JSON.parse(readFileSync(path.join(ST, '_pred/horizontal.json'), 'utf8')).scores.bevy.rows
const jp = JSON.parse(readFileSync(path.join(ST, '_pred/jump.json'), 'utf8'))
const jkey = Object.keys(jp.scores).find((k) => k.endsWith('/bevy') && k !== 'bevy-trace')

const r4 = (x) => (x == null ? null : +(+x).toFixed(4))
const HZ_SPEED = { 'jog-W-hold2.0-release': 8, 'run-W1.5-reverse-S1.5-release': 10, 'walk-D-tap0.1': 1.5 }
const hzPred = (scenario, metric, fps) => hz.find((r) => r.scenario === scenario && r.metric === metric && r.fps === fps)

// Release-phase sweep (harness/candidates/scratch-tools/phase-sweep.ts, see stages/S0-investigation.txt): each
// metric's distribution when the input lands at every phase of the recorded answer schedules. A real run is one
// draw from it, so a horizontal check is the sweep's envelope widened by one frame (travel at the scenario's
// speed, 1/fps for stopT, 0.05 m/s for peak); `predicted` is the sweep mean. Exact agreement with the run's own
// schedule is checked separately by the per-run replay (expect.replay, bevy-drive/stage.mjs).
const SWEEP_F = path.join(ST, '_pred/horizontal-sweep.json')
const sweep = existsSync(SWEEP_F) ? JSON.parse(readFileSync(SWEEP_F, 'utf8')).sweep : null
const SWEEP_METRIC = { peakSpeed: 'peak', stopT: 'stopT', stopDistPos: 'stopD', heldDist: 'held', over: 'over', totalDist: 'total' }
const REPLAY = {
  scene: 'rendering/bevy-explorer/source/movement-scene/src',
  // per-run replay vs the real run: |real - replay| <= tol; maxDv = worst frame of vel_requested (m/s)
  tol: { stopDistPos: 0.01, stopT: 0.002, heldDist: 0.05, peakSpeed: 0.01, totalDist: 0.05, over: 0.05 },
  maxDv: 0.05,
}

function horizontalChecks(scenario, fps) {
  if (!sweep) return horizontalChecksPoint(scenario, fps)
  const v = HZ_SPEED[scenario]
  const s = sweep[`${scenario}__fps${fps}`]
  const metrics = ['peakSpeed', 'stopT', 'stopDistPos', 'heldDist',
    ...(scenario.startsWith('run') ? ['over'] : []), ...(scenario.startsWith('walk') ? ['totalDist'] : [])]
  return metrics.map((metric) => {
    const d = s[SWEEP_METRIC[metric]]
    const u = hzPred(scenario, SWEEP_METRIC[metric], fps)
    const m = metric === 'peakSpeed' ? 0.05 : metric === 'stopT' ? 1 / fps : v / fps
    return { scenario, fps, metric, kind: 'range', lo: r4(Math.max(0, d.min - m)), hi: r4(d.max + m),
      predicted: r4(d.mean), predictedOwnRelease: r4(d.own), p05: r4(d.p05), p95: r4(d.p95), unity: r4(u?.unity),
      src: `harness bevy mode, release-phase sweep (n ${d.n}) +- one frame`,
      why: 'one run is one draw of the release phase against the answer schedule' }
  })
}

// horizontal checks for one scenario x fps; tolerances in s / m / m/s, scaled by one frame of travel
// (point prediction from each profile's own release; used only without stages/_pred/horizontal-sweep.json)
function horizontalChecksPoint(scenario, fps) {
  const v = HZ_SPEED[scenario]
  const p = (m) => hzPred(scenario, m, fps)
  const c = []
  const add = (metric, kind, expect, tol, src, why) =>
    c.push({ scenario, fps, metric, kind, expect: r4(expect), tol: r4(tol), predicted: r4(src?.cand),
      unity: r4(src?.unity), src: 'harness bevy mode (validated)', why })
  const peak = p('peak')
  add('peakSpeed', 'abs', peak.cand, 0.05, peak, 'engine speed default reaches the scene (1.5 / 8 / 10)')
  const stopT = p('stopT')
  c.push({ scenario, fps, metric: 'stopT', kind: 'max', expect: r4(2 / fps + 0.02), predicted: r4(stopT?.cand),
    unity: r4(stopT?.unity), why: 'stop within about 1 frame + one 0.02 s step of input delay (old scene: 0.17-0.29 s)' })
  const stopD = p('stopD')
  add('stopDistPos', 'abs', stopD.cand, v / fps + 0.03, stopD, 'one frame of travel')
  if (scenario.startsWith('jog')) {
    const h = p('held')
    add('heldDist', 'abs', h.cand, Math.max(0.02 * h.cand, v / fps), h, '2 % or one frame')
  }
  if (scenario.startsWith('run')) {
    const h = p('held'), o = p('over')
    add('heldDist', 'abs', h.cand, 0.25 + v / fps, h, 'two legs: timing-sensitive')
    add('over', 'abs', o.cand, v / fps + 0.05, o, 'reverse overshoot: one frame')
  }
  if (scenario.startsWith('walk')) {
    const t = p('total'), h = p('held')
    add('totalDist', 'abs', t.cand, 0.03 + v / fps, t, 'tap total')
    add('heldDist', 'abs', h.cand, 0.03 + v / fps, h, 'tap while held')
  }
  return c
}

// Press-phase sweep for S3 (harness/candidates/scratch-tools/jump-sweep.ts, stages/S3-investigation.txt): each jump
// metric's distribution when the input lands at every phase of the S3 run's answer schedules (and the old Bevy jump
// profiles of the same scenarios, hitches > 75 ms skipped). A real run is one draw from it, so each check is the
// sweep's envelope widened by one frame; `predicted` is the sweep mean. The exact prediction for a run is the per-run
// replay (expect.replay with tool 'jump', bevy-drive/stage.mjs -> jump-replay-check.ts).
const JSWEEP_F = opt('--jump-sweep', path.join(ST, '_pred/jump-sweep.json'))
const jsweep = existsSync(JSWEEP_F) ? Object.values(JSON.parse(readFileSync(JSWEEP_F, 'utf8')).scenes)[0].summary : null
const JREPLAY = {
  tool: 'jump',
  scene: 'rendering/bevy-explorer/source/movement-scene/src',
  // |real - replay| <= tol per metric kind; maxDv = worst frame of vel_requested over x, y, z (m/s)
  tol: { airSegments: 0, takeoffLatency: 0.002, apex: 0.005, airtime: 0.002, airDist: 0.01, landSpeed: 0.05,
    stopDist: 0.01, gapFromPrevLand: 0.002 },
  maxDv: 0.05,
}
function jumpChecksSweep(scenario, fps) {
  const s = jsweep[scenario]
  if (!s) throw new Error(`no ${scenario} in ${JSWEEP_F}`)
  const vmax = Math.max(1, ...Object.entries(s).filter(([k]) => k.endsWith('.landSpeed')).map(([, d]) => d.max))
  const margin = (k) => {
    const m = k.split('.').pop()
    return { apex: 0.03, airtime: 1 / fps, takeoffLatency: 1 / fps, gapFromPrevLand: 1 / fps, landSpeed: 0.1,
      airDist: vmax / fps, stopDist: vmax / fps, airSegments: 0 }[m]
  }
  const c = [
    // the buffer scenario presses just before landing, in the air by design
    ...(scenario === 'jump-stand-buffer' ? [] : [
      { scenario, fps, metric: 'airbornePresses', kind: 'eq', expect: 0, tol: 0, predicted: 0, unity: 0, why: 'no press while airborne' }]),
    { scenario, fps, metric: 'unpressed', kind: 'eq', expect: 0, tol: 0, predicted: 0, unity: 0, why: 'no airborne stretch without a press' },
  ]
  for (const [k, d] of Object.entries(s)) {
    if (k.startsWith('_') || margin(k) == null) continue
    const m = margin(k)
    c.push({ scenario, fps, metric: k, kind: 'range', lo: r4(Math.max(0, d.min - m)), hi: r4(d.max + m),
      predicted: r4(d.mean), predictedOwnRun: r4(d.own), p05: r4(d.p05), p95: r4(d.p95), unity: r4(d.unity),
      src: `harness, press-phase sweep on the S3 schedules (n ${d.n}) +- one frame`,
      why: 'one run is one draw of the press phase against the answer schedule' })
  }
  return c
}

// jump checks from the harness 'bevy' mode set (Bevy frame times, input timing and answer schedule)
// (point prediction; used only without stages/_pred/jump-sweep.json)
function jumpChecks(scenario, fps, set, unity, src) {
  const c = []
  const add = (metric, kind, expect, tol, u, why) =>
    c.push({ scenario, fps, metric, kind, expect: r4(expect), tol: r4(tol), predicted: r4(expect), unity: r4(u), src, why })
  add('airSegments', 'eq', set.airSegments, 0, unity?.airSegments, 'takeoffs as pressed')
  add('airbornePresses', 'eq', set.airbornePresses, 0, unity?.airbornePresses, 'no press while airborne')
  add('unpressed', 'eq', 0, 0, unity?.unpressed, 'no airborne stretch without a press')
  set.jumps.forEach((j, k) => {
    const u = unity?.jumps?.[k]
    const n = `jump${k + 1}`
    if (!j.tookOff) return
    c.push({ scenario, fps, metric: `${n}.takeoffLatency`, kind: 'max', expect: 0.06, predicted: r4(j.takeoffLatency),
      unity: r4(u?.takeoffLatency), src, why: '<= 3.5 frames' })
    add(`${n}.apex`, 'abs', j.apex, Math.max(0.1, 0.08 * j.apex), u?.apex, 'tap ~1.3 / held ~1.9 / run held ~2.9 m')
    add(`${n}.airtime`, 'abs', j.airtime, 0.05, u?.airtime, '3 frames')
    add(`${n}.airDist`, 'abs', j.airDist, Math.max(0.4, 0.08 * j.airDist), u?.airDist, '')
    add(`${n}.landSpeed`, 'abs', j.landSpeed, Math.max(0.35, 0.25 * j.landSpeed), u?.landSpeed, 'air drag 8 -> 7.74')
    if (j.stopDist != null && !j.keysAtLanding) {
      c.push({ scenario, fps, metric: `${n}.stopDist`, kind: 'max', expect: r4(j.stopDist + 0.1),
        predicted: r4(j.stopDist), unity: r4(u?.stopDist), src, why: 'no key on landing: stops on the landing frame' })
    }
  })
  return c
}

const unityJump = (id) => {
  // Unity mean set is not in the table; rebuild a per-jump mean from the score rows' unity column
  const rows = jp.scores[jkey].rows.filter((r) => r.scenario === id)
  if (!rows.length) return null
  const jumps = []
  for (const r of rows) if (r.jump > 0) (jumps[r.jump - 1] ??= {})[r.metric] = r.unity
  const seg = rows.find((r) => r.metric === 'airSegments')
  return { airSegments: seg?.unity, airbornePresses: 0, unpressed: 0, jumps }
}

// S3-dj-60, double jump (double-jump/PLAN.md section 4): one scenario per outcome type, every one recorded in Unity
// (traces/unity-dj/unity and traces/unity-2040/dj/unity, 2 repeats each, pooled). [file in double-jump/scenarios-dj, what it pins]
const DJ_DIR = 'double-jump/scenarios-dj'
const DJ = [
  ['dj-stand-tap-2nd0.35', 'air jump, tapped first jump, early fall'],
  ['dj-stand-hold-2nd0.75__fps60', 'air jump, held first jump, mid fall'],
  ['dj-stand-tap-2nd0.65', 'air jump, late fall (~0.09 s before touchdown; the press that opened the glider before)'],
  ['dj-stand-3rd-tap-early', 'third press while the air jump rises (before the glide-ready time): lost'],
  ['dj-stand-3rd-hold', 'third press held after the air jump: glide'],
  ['dj-walk-W-hold-2nd0.60', 'walk: the launch pushes along the keys at 8 m/s, then decays'],
  ['dj-jog-W-release-before-2nd', 'no keys on the launch step: horizontal stop'],
  ['dj-stand-hold-2nd0.60-holdland', 'air press held through the landing: boosted rise, no re-jump, no glide'],
  ['jump-stand-buffer', 'press ~0.02 s before touchdown: jump on landing, or (other tick phases) air jump / lost'],
]
if (argv.includes('--dj-ids')) { console.log(DJ.map(([f]) => f).join(',')); process.exit(0) }
const djScenario = (f) => JSON.parse(readFileSync(path.join(ROOT, DJ_DIR, `${f}.json`), 'utf8'))
const DJSWEEP_F = opt('--dj-sweep', path.join(ST, '_pred/dj-sweep.json'))
const djsweep = existsSync(DJSWEEP_F) ? JSON.parse(readFileSync(DJSWEEP_F, 'utf8')) : null
const DJREPLAY = {
  tool: 'dj',
  scene: 'rendering/bevy-explorer/source/movement-scene/src',
  // replay of each run (harness/candidates/scratch-tools/dj-stage.ts check --scene): the same opening classes, and
  // |real - replay| <= tol per dj.* metric; maxDv = worst frame of vel_requested over x, y, z (m/s)
  tol: { airSegments: 0, hover: 0.002, apex2T: 0.002, landAfterPress: 0.002, launchY: 0.005, apex2: 0.005,
    apex2AboveLaunch: 0.005, side01: 0.05 },
  maxDv: 0.05,
}
// Double-jump checks. Outcome (hard check, kind 'in'): the opening class of every press (ground / air / buffered /
// glide / lost, harness/lib/dj.ts), classified from the avatar's kinematics as the Bevy trace shows it. Allowed: the
// outcomes of the Unity repeats; for jump-stand-buffer, whose outcome follows the 50 Hz tick phase in Unity, every
// outcome of the validated rules model's phase spread (double-jump/real/phase-sweep.json). A jump on landing counts
// as 'buffered' when the press frame is airborne and as 'ground' when it is the landing frame itself.
// Metrics: the press-phase sweep's envelope (dj-stage.ts sweep on the S3 schedules) widened by one frame, for every
// metric that every sweep run has (an outcome-dependent metric is not checked).
function djChecks(file) {
  const s = djsweep?.summary?.[file]
  if (!s) throw new Error(`no ${file} in ${DJSWEEP_F} (README section 3: dj-stage.ts sweep)`)
  const id = djScenario(file).id, fps = 60, u = s.unity ?? {}
  const allowed = new Set(u.open ?? [])
  if (file === 'jump-stand-buffer') for (const k of Object.keys(u.spread ?? {})) allowed.add(k)
  for (const k of [...allowed]) if (/ buffered$/.test(k)) allowed.add(k.replace(/ buffered$/, ' ground'))
  const runs = s.udt.runs
  const ok = Object.entries(s.udt.open).filter(([k]) => allowed.has(k)).reduce((a, [, v]) => a + v, 0)
  if (ok < runs) console.log(`  note ${id}: ${runs - ok}/${runs} sweep runs give an outcome outside ${[...allowed].join(' / ')}`)
  const src = `harness, press-phase sweep on the S3 schedules (n ${runs}) +- one frame`
  const c = [{ scenario: id, fps, metric: 'dj.open', kind: 'in', expect: [...allowed], predicted: s.udt.open,
    predictedIdeal: s.ideal['dj.open'], predictedPass: r4(ok / runs), unity: u.open ?? null,
    src: `outcome classes; allowed = Unity ${file === 'jump-stand-buffer' ? 'phase spread' : 'repeats'}`,
    why: 'the outcome of every press (hard check)' }]
  const margin = { 'dj.airSegments': 0, 'dj.hover': 1 / fps, 'dj.apex2T': 1 / fps, 'dj.landAfterPress': 1 / fps,
    'dj.launchY': 0.1, 'dj.apex2': 0.1, 'dj.apex2AboveLaunch': 0.03, 'dj.side01': 0.1 }
  for (const [k, d] of Object.entries(s.udt.metrics)) {
    if (margin[k] == null || d.n !== runs) continue
    c.push({ scenario: id, fps, metric: k, kind: 'range', lo: r4(Math.max(0, d.min - margin[k])), hi: r4(d.max + margin[k]),
      predicted: r4(d.mean), predictedIdeal: r4(s.ideal[k]), p05: r4(d.p05), p95: r4(d.p95), unity: r4(u.metrics?.[k]), src,
      why: 'one run is one draw of the press phase against the answer schedule' })
  }
  return c
}

const HZ = ['jog-W-hold2.0-release', 'run-W1.5-reverse-S1.5-release', 'walk-D-tap0.1']
const JUMPS = [
  'jump-stand-tap0.1', 'jump-stand-hold0.5', 'jump-jog-W-tap0.1', 'jump-jog-W-hold0.5', 'jump-run-W-hold0.5',
  'jump-jog-W-land-release-before', 'jump-jog-W-air-release', 'jump-jog-stop-0', 'jump-jog-W-hop3',
]
const suiteBase = { dt: 'real', base: 'any', spawn: 'none', headed: true, vsync: true, repeats: 1 }

const STAGES = [
  {
    dir: 'S0-smoke', replay: true, title: 'S0 smoke: local scene + engine, one jog stop at 60 fps',
    scenarios: [['scenarios', 'jog-W-hold2.0-release']], suite: { ...suiteBase, fps: [60] },
    checks: () => horizontalChecks('jog-W-hold2.0-release', 60),
  },
  {
    dir: 'S1-horizontal-60', replay: true, title: 'S1 horizontal at 60 fps: jog stop, run reverse, walk tap',
    scenarios: HZ.map((s) => ['scenarios', s]), suite: { ...suiteBase, fps: [60] },
    checks: () => HZ.flatMap((s) => horizontalChecks(s, 60)),
  },
  {
    dir: 'S2-horizontal-30-144', replay: true, title: 'S2 horizontal at 30 and 144 fps',
    scenarios: HZ.map((s) => ['scenarios', s]), suite: { ...suiteBase, fps: [30, 144] },
    checks: () => HZ.flatMap((s) => [30, 144].flatMap((f) => horizontalChecks(s, f))),
  },
  {
    dir: 'S3-jumps-60', title: 'S3 jumps at 60 fps', replay: !!jsweep, replayCfg: JREPLAY,
    scenarios: JUMPS.map((s) => ['scenarios-jump', s]),
    suite: { ...suiteBase, fps: [60] }, grounded: 'contact',
    checks: () => jsweep
      ? JUMPS.flatMap((s) => jumpChecksSweep(s, 60))
      : JUMPS.flatMap((s) => jumpChecks(s, 60, jp.table[s][jkey], unityJump(s), 'harness bevy mode (validated on flat ground)')),
  },
  {
    // double jump; jump-stand-buffer (before: _pending-glider) is here because a second press now makes an air jump,
    // not a glide (stages/S3-dj-60/README.txt)
    dir: 'S3-dj-60', title: 'S3-dj double jump at 60 fps', dj: true, replay: true, replayCfg: DJREPLAY,
    scenarios: DJ.map(([f]) => [DJ_DIR, f, djScenario(f).id]),
    suite: { ...suiteBase, fps: [60] }, grounded: 'contact',
    checks: () => DJ.flatMap(([f]) => djChecks(f)),
  },
]

if (DIFF) {
  // compare the fresh prediction with the last real-client run per stage
  const floors = (m) => (/Speed|peak/.test(m) ? 0.1 : /T$|Latency|airtime|gap/.test(m) ? 0.02 : 0.05)
  let any = false
  for (const st of STAGES.filter((x) => !x.pending)) {
    const lastF = path.join(ST, st.dir, 'last-run.json')
    if (!existsSync(lastF)) { console.log(`${st.dir}: no last-run.json (never run): RUN`); any = true; continue }
    const last = JSON.parse(readFileSync(lastF, 'utf8'))
    const moved = []
    for (const c of st.checks()) {
      if (c.kind === 'in') {
        // outcome classes: moved when the last real run shows one the new expectation does not allow
        const bad = last.results.filter((r) => r.scenario === c.scenario && r.fps === c.fps && r.metric === c.metric && !c.expect.includes(r.value))
        if (bad.length) moved.push(`${c.scenario}@${c.fps} ${c.metric}: last real ${bad.map((r) => r.value).join(' / ')} not in ${c.expect.join(' / ')}`)
        continue
      }
      const pred = c.kind === 'abs' || c.kind === 'eq' ? c.expect : c.predicted
      const meas = last.results.filter((r) => r.scenario === c.scenario && r.fps === c.fps && r.metric === c.metric)
        .map((r) => r.value).filter((v) => typeof v === 'number')
      if (pred == null || !meas.length) continue
      const m = meas.reduce((a, b) => a + b, 0) / meas.length
      const d = Math.abs(pred - m)
      const discrete = c.kind === 'eq'
      if (discrete ? d > 0 : d > Math.max(X * Math.abs(m), floors(c.metric))) {
        moved.push(`${c.scenario}@${c.fps} ${c.metric}: predicted ${pred} vs last real ${+m.toFixed(4)}`)
      }
    }
    console.log(`${st.dir}: ${moved.length ? 'RUN' : 'skip'} (${moved.length} metric(s) moved > ${X * 100}% / floor)`)
    for (const l of moved) console.log(`   ${l}`)
    any ||= moved.length > 0
  }
  any = cpuDiff() || any
  process.exit(any ? 3 : 0)
}

// Offline cost guard (harness/candidates/scratch-tools/cpu-bench.ts --baseline ... --json stages/_pred/cpu.json):
// FAIL when the candidate's us/tick or active casts/tick exceed maxRatio x the baseline scene's (same process).
// S5-cpu (real client) must run when the guard fails, when the casts per tick changed, or when an offline ratio rose
// by more than 0.1 since S5's last real run (S5-cpu/last-run.json offline.checks).
function cpuDiff() {
  const f = path.join(ST, '_pred/cpu.json')
  if (!existsSync(f)) { console.log('cpu guard: no stages/_pred/cpu.json (run cpu-bench.ts, README §3): RUN S5-cpu'); return true }
  const cpu = JSON.parse(readFileSync(f, 'utf8'))
  const srcDir = REPO + '/rendering/bevy-explorer/source/movement-scene/src'
  const newest = Math.max(...readdirSync(srcDir).map((n) => statSync(path.join(srcDir, n)).mtimeMs))
  const stale = newest > Date.parse(cpu.measuredAt)
  const line = (c) => `${c.scenario} ${c.metric} x${c.ratio} (${c.candidate} vs ${c.baseline}${c.detail ? `; ${c.detail}` : ''})`
  console.log(`cpu guard (offline, max x${cpu.maxRatio}): ${cpu.pass ? 'PASS' : 'FAIL'}${stale ? '  STALE: src changed after cpu.json, re-run cpu-bench.ts' : ''}`)
  for (const c of cpu.checks) console.log(`   ${c.pass ? 'PASS' : 'FAIL'} ${line(c)}`)
  for (const w of cpu.warnings ?? []) console.log(`   WARN ${w}`)
  const why = []
  if (!cpu.pass) why.push('offline guard FAIL')
  if (stale) why.push('cpu.json stale')
  const lastF = path.join(ST, 'S5-cpu', 'last-run.json')
  const last = existsSync(lastF) ? JSON.parse(readFileSync(lastF, 'utf8')) : null
  if (!last?.offline || last.headless) why.push('no headed S5 run with an offline snapshot yet')
  else {
    for (const c of cpu.checks) {
      const was = last.offline.checks.find((o) => o.scenario === c.scenario && o.metric === c.metric)
      if (!was) continue
      if (c.metric === 'activeCastsPerTick' && c.candidate !== was.candidate) why.push(`${c.scenario} casts/tick ${was.candidate} -> ${c.candidate}`)
      if (c.metric === 'usPerTick' && c.ratio - was.ratio > 0.1) why.push(`${c.scenario} us/tick ratio x${was.ratio} -> x${c.ratio}`)
    }
  }
  console.log(`S5-cpu: ${why.length ? `RUN (${why.join('; ')})` : 'skip'}`)
  return why.length > 0
}

// --only <stage dir> writes just that stage; --out-dir <dir> writes it there instead of stages/ (a candidate's
// expectation, e.g. with --jump-sweep <a candidate's sweep> and --replay-scene <its src relative to <repo root>>)
const ONLY = opt('--only'), OUT_DIR = opt('--out-dir')
if (opt('--replay-scene')) JREPLAY.scene = opt('--replay-scene')
for (const st of STAGES.filter((x) => !ONLY || x.dir === ONLY)) {
  const dir = OUT_DIR ? path.join(OUT_DIR, st.dir) : path.join(ST, st.dir)
  rmSync(path.join(dir, 'scenarios'), { recursive: true, force: true })
  mkdirSync(path.join(dir, 'scenarios'), { recursive: true })
  // [source dir, file, stage id (default: the file name)]; stage.mjs finds traces by the stage id = the scenario's id
  for (const [from, id, as = id] of st.scenarios) {
    copyFileSync(path.join(ROOT, from, `${id}.json`), path.join(dir, 'scenarios', `${as}.json`))
  }
  const checks = st.checks()
  const expect = {
    stage: st.title,
    generated: new Date().toISOString(),
    scene: 'rendering/bevy-explorer/source/movement-scene/src at ' + execSync('git -C ' + REPO + ' log -1 --format="%h %s"').toString().trim(),
    engineSha: ENGINE_SHA,
    url: URL,
    portable: 'http://localhost:8010',
    suite: st.suite,
    grounded: st.grounded ?? 'engine',
    ...(st.groundedEps ? { groundedEps: st.groundedEps } : {}),
    // bevy-drive/stage.mjs: dj.* metrics per run from harness/candidates/scratch-tools/dj-stage.ts check
    ...(st.dj ? { dj: { tool: 'harness/candidates/scratch-tools/dj-stage.ts' } } : {}),
    validity: { mismatch: 0, minFpsRatio: 0.75 },
    checks,
    ...(st.replayCfg ? (st.replay ? { replay: st.replayCfg } : {}) : st.replay && sweep ? { replay: REPLAY } : {}),
  }
  writeFileSync(path.join(dir, 'expect.json'), JSON.stringify(expect, null, 1))
  console.log(`${st.dir}: ${st.scenarios.length} scenario(s), ${checks.length} checks x ${st.suite.fps.length > 1 ? 'per-fps' : st.suite.fps[0] + ' fps'}`)
}
