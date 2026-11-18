const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// S5-cpu: the movement scene's real CPU/frame cost in the Bevy web client, A/B/C on one engine build.
//
//   node stages/S5-cpu/run.mjs [--variants B] [--fps 60] [--repeats 2] [--rounds 1] [--headless] [--vsync]
//                              [--interval 100] [--no-profile] [--coverage] [--out <dir>] [--engine-sha c9b868f6c]
//                              [--tick-ratio 1.5] [--p95-delta 0.5] [--share-drop 0.05] [--write-baseline]
//   node stages/S5-cpu/run.mjs --analyze <run dir> [--variants B] [--out <report dir>] [--write-baseline]
//                              # dry run: re-analyze a run's raw files, no browser; --variants keeps only those runs,
//                              # --out writes report.json/txt there instead of into <run dir>
//
// Default: only B runs; A and C come from the stored reference stages/S5-cpu/baseline.json (a headed A/B/C run, its
// medians per variant@fps, engine sha, date, source dir; BASELINE.txt is the readable copy). The report says the
// reference is stored, with its date and engine, and WARNs when this run's engine differs from the baseline's. A run
// that includes A (--variants A,B,C, a deliberate re-baseline) compares B against its own A and C; --write-baseline
// then stores that run's A@* and C@* as the new baseline.json (headed runs only).
//
// Variants (each its own Chrome, same engine on :5173; only ?portables= differs):
//   A  :8011  scene src of 219bc65f9 (PORT=8011 SCENE_DIR=$PWD/local-scene-a SCENE_REV=219bc65f9 serve-local-scene.sh start)
//   B  :8010  the tracked scene as served by serve-local-scene.sh start (working tree)
//   C  :8012  an empty portable (stages/S5-cpu/empty-scene; PORT=8012 SCENE_DIR=$PWD/local-scene-c SCENE_SRC=... start):
//             the engine has no "no movement scene" switch (empty ?portables= falls back to basiccontroller.dcl.eth),
//             so C is the floor any portable costs: the SDK tick, CRDT and runtime ops, no movement code. The avatar
//             does not move in C (no AvatarMovement), so C's frame times are also "no locomotion at all".
// Per variant: boot (--disable-gpu-vsync --disable-frame-rate-limit unless --vsync, so 1000 = uncapped), PREFLIGHT
// (/live_scenes lists the variant's served hash as a portable, no other Basic Controller; /performance_state version
// has the engine sha), find the scene's worker (the driver keeps sandbox_worker targets attached; V8 best-effort
// coverage names the one whose scene script defines applyMovement, or s5EmptyPortableMarker for C; Debugger gives
// that script's source, whose esbuild "// src/..." sections are the scene's own code), a 5 s warm-up run, then the
// scenario (scenarios/cpu-circle-jump-20s.json: 20 s jogging an octagon, a jump tap every 1.5 s) at each fps x
// repeat. From the run's start ("running") to its end, on the scene worker only: the CDP sampling Profiler
// (--interval us); on the app frame: Performance.getMetrics (main-thread task time).
// Measured per run:
//   frame   main-thread frame time from the trace's dt (engine clock): mean, p50, p95, p99, max; app TaskDuration share
//   scene   ticks in the window: A/B = the trace's reply frames (one reply per tick, at most one per frame, never two in
//           flight), C = its own counter (self.__s5Ticks), or onUpdate calls with --coverage (precise coverage; it
//           deoptimizes the worker once, so it is off by default); ticks/s, reply share (frames with
//           extra.scene_tick), reply lag (dispatch frame to reply frame, frames and ms, as harness/extract.ts)
//   worker  sampled CPU per tick (us). Tick work = scene (the scene's own src/ and all it calls) + sdkCrdt (the SDK's
//           CRDT encode/decode in JS) + sdk (rest of the scene script) + ops (wasm/op glue called from the script) +
//           runtime (the scene runtime's wasm run by the relay pump) + gc. Floor = relayEngine (the engine module's
//           wasm in the worker) + relayJs (the pump loop, which polls every 0-1 ms) + program + other. Also busy ms per
//           wall second (whole worker, and tick work alone)
//   memory  scene worker JS heap (Runtime.getHeapUsage), engine wasm memory (/performance_state engineMemoryMiB),
//           app frame JS heap
// Report: <out>/report.json + report.txt, and stages/S5-cpu/last-run.json (headless: last-run-headless.json) with the
// offline guard's stages/_pred/cpu.json in it (gen-expect --diff compares against that). Medians over repeats/rounds.
// Checks (per fps): B tick work per tick <= tick-ratio x A's; B frame p95 - A frame p95 <= p95-delta ms;
// B reply share >= A share - share-drop. Exit 0 PASS, 1 FAIL, 2 a server is down.
// Headless numbers are not evidence (no vsync, software compositing, CPU shared with the rasterizer): the report and
// its file name say "headless", and a headless run never writes last-run.json.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = LAB
const HERE = path.join(ROOT, 'stages/S5-cpu')
const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d }
const has = (n) => argv.includes(n)
const say = (s) => console.log(s)
const TH = {
  tickRatio: Number(opt('--tick-ratio', 1.5)),
  p95DeltaMs: Number(opt('--p95-delta', 0.5)),
  shareDrop: Number(opt('--share-drop', 0.05)),
}
const BASE_URL = 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=-105,-141'
const VARIANTS = {
  A: { label: 'old scene (219bc65f9 src)', portable: 'http://localhost:8011', served: 'local-scene-a/served.json', marker: 'applyMovement' },
  B: { label: 'tracked scene (as served on :8010)', portable: 'http://localhost:8010', served: 'local-scene/served.json', marker: 'applyMovement' },
  C: { label: 'empty portable (no movement code)', portable: 'http://localhost:8012', served: 'local-scene-c/served.json', marker: 's5EmptyPortableMarker' },
}
const SCENARIO = JSON.parse(readFileSync(path.join(HERE, 'scenarios/cpu-circle-jump-20s.json'), 'utf8'))
const WARMUP = { ...SCENARIO, id: 'cpu-warmup-5s', duration: 5, events: SCENARIO.events.filter((e) => e.t < 5) }

// ------------------------------------------------------------------ statistics
const sorted = (a) => [...a].sort((x, y) => x - y)
const q = (a, p) => { if (!a.length) return null; const s = sorted(a); return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] }
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null)
const med = (a) => { const v = a.filter((x) => typeof x === 'number' && Number.isFinite(x)); return v.length ? q(v, 0.5) : null }
// a CDP call on a worker that never answers (a worker parked in Atomics.wait) must not hang the run
const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer in ${ms} ms`)), ms).unref())])
const r3 = (x) => (typeof x === 'number' && Number.isFinite(x) ? +x.toFixed(3) : x ?? null)

/** Main-thread frame times, reply share and lag from a /movement_trace jsonl. */
export function traceStats(text) {
  const lines = text.trim().split('\n').map((l) => JSON.parse(l))
  const frames = lines.filter((l) => l.type === 'frame')
  const footer = lines.find((l) => l.type === 'footer') ?? {}
  const dts = frames.slice(1).map((f) => f.dt * 1000)
  const reply = frames.map((_, i) => i).filter((i) => frames[i].extra?.scene_tick === 1)
  // the scene is sent at most once per frame and never while in flight: the tick replying on frame r was dispatched
  // on the frame after the previous reply (harness/extract.ts)
  const lagF = [], lagMs = []
  for (let k = 1; k < reply.length; k++) {
    const d = reply[k - 1] + 1, r = reply[k]
    lagF.push(r - d)
    lagMs.push((frames[r].t - (frames[d].t - frames[d].dt)) * 1000)
  }
  const dist = frames.length ? Math.hypot(frames.at(-1).pos[0] - frames[0].pos[0], frames.at(-1).pos[2] - frames[0].pos[2]) : 0
  return {
    frames: frames.length, seconds: r3(frames.length ? frames.at(-1).t : 0), fps: r3(dts.length ? 1000 / mean(dts) : 0),
    frameMs: { mean: r3(mean(dts)), p50: r3(q(dts, 0.5)), p95: r3(q(dts, 0.95)), p99: r3(q(dts, 0.99)), max: r3(Math.max(...dts)) },
    replies: reply.length, share: r3(frames.length ? reply.length / frames.length : 0),
    lagFrames: { p50: q(lagF, 0.5), p95: q(lagF, 0.95), max: lagF.length ? Math.max(...lagF) : null },
    lagMs: { p50: r3(q(lagMs, 0.5)), p95: r3(q(lagMs, 0.95)) },
    mismatch: footer.input_mismatch_frames ?? null, clientVersion: lines[0]?.client_version, endDist: r3(dist),
  }
}

// Worker CPU categories (per sample, by its whole stack):
//   tick work (scales with what the scene does each tick):
//     scene    the scene's own src/ (its systems and all they call: ecs-math, component get/set, raycast callbacks)
//     sdkCrdt  the SDK's CRDT receive/send in JS (decode/encode of component updates)
//     sdk      the rest of the scene script (engine.update, the SDK's own systems)
//     ops      the runtime's wasm and op glue called from the scene script (crdt send/recv, begin tick, ...)
//     runtime  the scene runtime's wasm run by the relay pump (delivering/encoding the scene's messages)
//     gc
//   floor (the sandbox, about the same for any scene; it polls every 0-1 ms):
//     relayEngine  the engine module's wasm in the worker (relay_pump); relayJs  the pump loop's JS (step, enter,
//     postTask, sleep); program  V8 native time not in a JS frame; other
export const TICK_CATS = ['scene', 'sdkCrdt', 'sdk', 'ops', 'runtime', 'gc']
export const FLOOR_CATS = ['relayEngine', 'relayJs', 'program', 'other']
const CRDT_FN = /^(receiveMessages|sendMessages|sendToRenderer|crdtSendToRenderer|onmessage|send|readMessage|deserialize\w*|serialize\w*|getUpdates|updateFromCrdt|appendNetworkMessages|\w*[Cc]rdt\w*)$/
/** The scene's own src in the script V8 runs: the esbuild module sections (a "// <path>" line starts one) whose path
 *  is src/... (not the entry-point wrapper), as [first, last] 0-based lines. */
export function srcRanges(source) {
  const lines = source.split('\n')
  const heads = []
  lines.forEach((l, i) => { const m = /^\/\/ ((?:src|node_modules|sdk-)\S*)$/.exec(l); if (m) heads.push([i, m[1]]) })
  const out = []
  heads.forEach(([i, p], k) => { if (/^src\//.test(p) && !/entry-point/.test(p)) out.push([i, (heads[k + 1]?.[0] ?? lines.length) - 1]) })
  return out
}

/** Worker CPU split from a V8 .cpuprofile. scene: { scriptId, srcRanges } of the scene script (null = unknown). */
export function profileStats(profile, scene) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]))
  const parent = new Map()
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  const cat = new Map()
  const classify = (id) => {
    if (cat.has(id)) return cat.get(id)
    const stack = []
    for (let x = id; x != null; x = parent.get(x)) stack.push(byId.get(x).callFrame)
    const leaf = stack[0]
    let c
    if (leaf.functionName === '(idle)') c = 'idle'
    else if (leaf.functionName === '(garbage collector)') c = 'gc'
    else if (leaf.functionName === '(program)' || leaf.functionName === '(root)') c = 'program'
    else {
      const inScene = (f) => scene && String(f.scriptId) === String(scene.scriptId)
      // the wasm module executing at the sample: the wasm-function frame nearest the leaf (the js-to-wasm / wasm-to-js
      // thunks carry an arbitrary module's url)
      const wasmFn = stack.find((f) => /^wasm-function\[/.test(f.functionName))
      const anyWasm = (f) => /\.wasm$/.test(f.url) || /^(js-to-wasm|wasm-to-js)/.test(f.functionName)
      if (stack.some(inScene)) {
        if (stack.some(anyWasm)) c = 'ops'
        else if (stack.some((f) => inScene(f) && scene.srcRanges?.some(([a, b]) => f.lineNumber >= a && f.lineNumber <= b))) c = 'scene'
        else if (stack.some((f) => inScene(f) && CRDT_FN.test(f.functionName))) c = 'sdkCrdt'
        else c = 'sdk'
      } else if (wasmFn && /dcl_scene_wasm/.test(wasmFn.url)) c = 'runtime'
      else if (wasmFn || stack.some(anyWasm)) c = 'relayEngine'
      else if (stack.some((f) => /sandbox_worker/.test(f.url)) || !leaf.url) c = 'relayJs'
      else c = 'other'
    }
    cat.set(id, c)
    return c
  }
  const us = { scene: 0, sdkCrdt: 0, sdk: 0, ops: 0, runtime: 0, gc: 0, relayEngine: 0, relayJs: 0, program: 0, other: 0, idle: 0 }
  const self = new Map()
  const deltas = profile.timeDeltas ?? []
  for (let i = 0; i < profile.samples.length; i++) {
    // a sample's time is the gap to the next one (the last one gets the median gap)
    const dt = i + 1 < deltas.length ? deltas[i + 1] : 0
    const id = profile.samples[i]
    us[classify(id)] += dt
    const f = byId.get(id).callFrame
    if (TICK_CATS.includes(classify(id))) {
      const k = `${classify(id)} ${f.functionName || '(anon)'}${f.url ? ' ' + path.basename(f.url) : ''}:${f.lineNumber}`
      self.set(k, (self.get(k) ?? 0) + dt)
    }
  }
  const wallUs = profile.endTime - profile.startTime
  const busyUs = wallUs - us.idle
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => ({ fn: k, ms: r3(v / 1000) }))
  return { wallMs: r3(wallUs / 1000), busyMs: r3(busyUs / 1000), us, top, samples: profile.samples.length }
}

// ------------------------------------------------------------------ analysis of a run directory
const BASELINE_F = path.join(HERE, 'baseline.json')
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')
// the engine a run's preflight saw (/performance_state version), else the --engine-sha it was started with
const engineOf = (setup, fallback) => setup.find((c) => / engine build$/.test(c.name) && c.pass)?.detail ?? fallback

/** variants: keep only these runs (null = every run in the dir); reportDir: where report.json/txt go. */
function analyzeDir(out, { variants = null, reportDir = out } = {}) {
  const raws = readdirSync(out).filter((f) => /^raw-.*\.json$/.test(f)).map((f) => JSON.parse(readFileSync(path.join(out, f), 'utf8')))
    .filter((r) => !variants || variants.includes(r.variant))
  const meta = JSON.parse(readFileSync(path.join(out, 'meta.json'), 'utf8'))
  if (variants) {
    meta.variants = Object.fromEntries(Object.entries(meta.variants).filter(([k]) => variants.includes(k)))
    meta.setup = (meta.setup ?? []).filter((c) => variants.some((v) => c.name.startsWith(`${v} `)))
  }
  const runs = []
  for (const raw of raws) {
    const tr = traceStats(readFileSync(path.join(out, raw.trace), 'utf8'))
    let pr = null
    if (raw.profile && existsSync(path.join(out, raw.profile))) {
      pr = profileStats(JSON.parse(readFileSync(path.join(out, raw.profile), 'utf8')), raw.scene)
    }
    const winS = pr ? pr.wallMs / 1000 : raw.windowMs / 1000
    // ticks in the profile window: precise coverage's onUpdate count (--coverage), else C's own counter, else the
    // trace's reply frames scaled to the window (A/B: one reply per tick, at most one per frame, never two in flight)
    const ticks = raw.ticks ?? raw.counterTicks ?? (tr.replies && tr.seconds ? Math.round((tr.replies / tr.seconds) * winS) : null)
    const tickSource = raw.ticks != null ? 'coverage' : raw.counterTicks != null ? 'scene counter' : tr.replies ? 'trace replies' : null
    const perTick = pr && ticks ? Object.fromEntries(Object.entries(pr.us).filter(([k]) => k !== 'idle').map(([k, v]) => [k, r3(v / ticks)])) : null
    if (perTick) {
      perTick.tick = r3(TICK_CATS.reduce((a, c) => a + perTick[c], 0))
      perTick.floor = r3(FLOOR_CATS.reduce((a, c) => a + perTick[c], 0))
      perTick.total = r3(perTick.tick + perTick.floor)
    }
    const taskMs = raw.perfAfter && raw.perfBefore ? (raw.perfAfter.TaskDuration - raw.perfBefore.TaskDuration) * 1000 : null
    runs.push({
      variant: raw.variant, fps: raw.fps, repeat: raw.repeat, round: raw.round ?? 1, trace: tr,
      ticks, tickSource, ticksPerS: r3(ticks / winS), perTickUs: perTick, workerBusyMsPerS: pr ? r3(pr.busyMs / winS) : null,
      tickMsPerS: pr ? r3(TICK_CATS.reduce((a, c) => a + pr.us[c], 0) / 1000 / winS) : null,
      workerTop: pr?.top, sampledMs: pr?.wallMs,
      mainTaskShare: taskMs != null ? r3(taskMs / raw.windowMs) : null,
      memory: { workerHeapMB: r3(raw.heapAfter?.usedSize / 2 ** 20), workerHeapTotalMB: r3(raw.heapAfter?.totalSize / 2 ** 20),
        engineMiB: raw.perfState?.engineMemoryMiB ?? null, appHeapMB: r3(raw.perfAfter?.JSHeapUsedSize / 2 ** 20) },
    })
  }
  // medians per variant x fps
  const groups = {}
  for (const r of runs) (groups[`${r.variant}@${r.fps}`] ??= []).push(r)
  const summary = {}
  for (const [k, rs] of Object.entries(groups)) {
    const m = (f) => r3(med(rs.map(f)))
    summary[k] = {
      variant: rs[0].variant, fps: rs[0].fps, runs: rs.length,
      fpsMeasured: m((r) => r.trace.fps),
      frameMs: { mean: m((r) => r.trace.frameMs.mean), p50: m((r) => r.trace.frameMs.p50), p95: m((r) => r.trace.frameMs.p95), p99: m((r) => r.trace.frameMs.p99), max: m((r) => r.trace.frameMs.max),
        p95Spread: r3(Math.max(...rs.map((r) => r.trace.frameMs.p95)) - Math.min(...rs.map((r) => r.trace.frameMs.p95))) },
      mainTaskShare: m((r) => r.mainTaskShare),
      share: m((r) => r.trace.share), lagFramesP95: m((r) => r.trace.lagFrames.p95), lagMsP50: m((r) => r.trace.lagMs.p50), lagMsP95: m((r) => r.trace.lagMs.p95),
      ticksPerS: m((r) => r.ticksPerS),
      perTickUs: rs[0].perTickUs ? Object.fromEntries(Object.keys(rs[0].perTickUs).map((c) => [c, m((r) => r.perTickUs?.[c])])) : null,
      workerBusyMsPerS: m((r) => r.workerBusyMsPerS), tickMsPerS: m((r) => r.tickMsPerS),
      memory: Object.fromEntries(Object.keys(rs[0].memory).map((c) => [c, m((r) => r.memory[c])])),
      mismatch: rs.map((r) => r.trace.mismatch), endDist: m((r) => r.trace.endDist),
    }
  }
  // A and C: this run's own when it ran them (a re-baseline), else the stored reference
  const hasOwnRef = runs.some((r) => r.variant === 'A')
  const baseline = !hasOwnRef && existsSync(BASELINE_F) ? JSON.parse(readFileSync(BASELINE_F, 'utf8')) : null
  const ref = (k) => summary[k] ?? baseline?.summary[k]
  const engineNow = engineOf(meta.setup ?? [], meta.engineSha)
  let reference = null
  if (baseline) {
    const same = String(engineNow).includes(baseline.engineSha) && (!baseline.engineVersion || !/^bevy-/.test(engineNow) || engineNow === baseline.engineVersion)
    reference = { file: rel(BASELINE_F), date: baseline.date, engineSha: baseline.engineSha, engineVersion: baseline.engineVersion,
      source: baseline.source, keys: Object.keys(baseline.summary), engineNow, sameEngine: same }
  }
  // checks
  const checks = []
  for (const fps of meta.fps) {
    const A = ref(`A@${fps}`), B = summary[`B@${fps}`], C = ref(`C@${fps}`)
    if (!A || !B) { checks.push({ name: `@${fps} A and B present`, pass: false, detail: `A ${!!A}${hasOwnRef ? '' : ` (stored baseline: ${baseline ? Object.keys(baseline.summary).join(', ') : 'no baseline.json'})`}, B ${!!B}` }); continue }
    const ta = A.perTickUs?.tick, tb = B.perTickUs?.tick
    checks.push({ name: `@${fps} tick cost B <= ${TH.tickRatio} x A`, pass: ta > 0 && tb > 0 && tb <= TH.tickRatio * ta,
      detail: `tick work B ${tb} us vs A ${ta} us = x${r3(tb / ta)} (scene src ${B.perTickUs?.scene} vs ${A.perTickUs?.scene} us; empty portable C ${C?.perTickUs?.tick ?? '-'} us; worker busy B ${B.workerBusyMsPerS} / A ${A.workerBusyMsPerS} / C ${C?.workerBusyMsPerS ?? '-'} ms/s)` })
    const dp = B.frameMs.p95 - A.frameMs.p95
    checks.push({ name: `@${fps} frame p95 B - A <= ${TH.p95DeltaMs} ms`, pass: dp <= TH.p95DeltaMs,
      detail: `B ${B.frameMs.p95} ms - A ${A.frameMs.p95} ms = ${r3(dp)} ms (C ${C?.frameMs.p95 ?? '-'} ms; repeat-to-repeat p95 spread A ${A.frameMs.p95Spread} / B ${B.frameMs.p95Spread} ms${Math.max(A.frameMs.p95Spread, B.frameMs.p95Spread) > TH.p95DeltaMs ? ': NOISIER THAN THE THRESHOLD, add --rounds or repeats' : ''})` })
    checks.push({ name: `@${fps} reply share B >= A - ${TH.shareDrop}`, pass: B.share >= A.share - TH.shareDrop,
      detail: `B ${B.share} vs A ${A.share} (lag p95 B ${B.lagFramesP95} / A ${A.lagFramesP95} frames)` })
  }
  const setup = meta.setup ?? []
  for (const r of runs) {
    if (r.trace.mismatch) setup.push({ name: `${r.variant}@${r.fps} r${r.repeat} input mismatch`, pass: false, detail: `${r.trace.mismatch}` })
    if (!r.ticks) setup.push({ name: `${r.variant}@${r.fps} r${r.repeat} ticks`, pass: false, detail: 'no tick count (no replies in the trace, no coverage)' })
  }
  const pass = checks.every((c) => c.pass) && setup.every((c) => c.pass)
  const report = { stage: 'S5-cpu', out, headless: meta.headless, vsync: meta.vsync, evidence: !meta.headless,
    engineSha: meta.engineSha, engineVersion: engineNow, startedAt: meta.startedAt, thresholds: TH, variants: meta.variants,
    reference, referenceSummary: baseline ? baseline.summary : null, scenario: SCENARIO.id, setup, checks, summary, runs,
    offline: existsSync(path.join(ROOT, 'stages/_pred/cpu.json')) ? JSON.parse(readFileSync(path.join(ROOT, 'stages/_pred/cpu.json'), 'utf8')) : null,
    pass, at: new Date().toISOString() }
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(path.join(reportDir, 'report.json'), JSON.stringify(report, null, 1))
  const txt = renderReport(report)
  writeFileSync(path.join(reportDir, 'report.txt'), txt)
  say(txt)
  return report
}

/** baseline.json from a headed run that has A (and C): its A@* and C@* medians, engine, date, source dir. */
function writeBaseline(report) {
  const keep = Object.fromEntries(Object.entries(report.summary).filter(([, s]) => s.variant === 'A' || s.variant === 'C'))
  const why = report.headless ? 'headless run' : !Object.values(keep).some((s) => s.variant === 'A') ? 'no A runs in it' : null
  if (why) { say(`baseline NOT written (${why}); re-baseline with a headed --variants A,B,C run`); return false }
  const b = {
    stage: 'S5-cpu', what: 'stored reference for B-only S5 runs: A (old scene) and C (empty portable) medians per variant@fps',
    engineSha: report.engineSha, engineVersion: report.engineVersion, date: (report.startedAt ?? report.at).slice(0, 10),
    startedAt: report.startedAt ?? null, source: rel(report.out), scenario: report.scenario, headless: report.headless, vsync: report.vsync,
    variants: Object.fromEntries(Object.entries(report.variants).filter(([k]) => k !== 'B')
      .map(([k, v]) => [k, { label: v.label, portable: v.portable, hash: v.hash, gameJsSha256: v.gameJsSha256, sceneRev: v.sceneRev, sceneSrc: v.sceneSrc }])),
    summary: keep, writtenAt: new Date().toISOString(),
  }
  writeFileSync(BASELINE_F, JSON.stringify(b, null, 1) + '\n')
  say(`baseline written: ${rel(BASELINE_F)} (${Object.keys(keep).join(', ')}; engine ${b.engineSha}, ${b.date}, from ${b.source})`)
  return true
}

function renderReport(rep) {
  const L = []
  const tag = rep.headless ? 'HEADLESS (not evidence: no vsync, software compositing)' : `headed${rep.vsync ? ' + vsync' : ', vsync off'}`
  L.push(`S5-cpu ${rep.scenario}, engine ${rep.engineSha}, ${tag}; out ${rep.out}`)
  for (const [k, v] of Object.entries(rep.variants)) L.push(`  ${k}: ${v.label}, ${v.portable}, ${v.hash?.slice(0, 28) ?? '?'}...`)
  const R = rep.reference
  if (R) {
    L.push(`  A, C: reference values are STORED, not re-run: ${R.file} (${R.keys.join(', ')}), measured ${R.date}, engine ${R.engineSha}`
      + ` (${R.engineVersion ?? '?'}), from ${R.source}`)
    if (!R.sameEngine) L.push(`  WARN engine differs from the baseline's: this run ${R.engineNow} vs baseline ${R.engineVersion ?? R.engineSha}; `
      + 'B vs A then mixes the engine change into the scene comparison (re-baseline: --variants A,B,C --write-baseline)')
  } else if (!Object.keys(rep.variants).includes('A')) L.push(`  A, C: no stored baseline (stages/S5-cpu/baseline.json missing)`)
  L.push('')
  L.push('us/tick: tick work = scene + sdkCrdt + sdk + ops + runtime + gc | floor = relayEngine + relayJs + program + other (see run.mjs header)')
  L.push('variant@fps  runs  fps    frame ms mean/p50/p95/p99/max      mainTask  share  lag p95 f/ms   ticks/s  us/tick: tick = scene + sdkCrdt + sdk + ops + runtime + gc | floor                    busy ms/s (tick)  heap MB  engine MiB')
  const rows = [...Object.values(rep.summary), ...Object.entries(rep.referenceSummary ?? {}).filter(([k]) => !rep.summary[k]).map(([, s]) => ({ ...s, ref: true }))]
  for (const s of rows.sort((a, b) => a.fps - b.fps || a.variant.localeCompare(b.variant))) {
    const t = s.perTickUs ?? {}
    L.push(`${`${s.variant}@${s.fps}${s.ref ? ' ref' : ''}`.padEnd(12)} ${String(s.runs).padEnd(5)} ${String(s.fpsMeasured).padEnd(6)} `
      + `${[s.frameMs.mean, s.frameMs.p50, s.frameMs.p95, s.frameMs.p99, s.frameMs.max].join('/').padEnd(32)} `
      + `${String(s.mainTaskShare).padEnd(9)} ${String(s.share).padEnd(6)} ${`${s.lagFramesP95}/${s.lagMsP95}`.padEnd(14)} ${String(s.ticksPerS).padEnd(8)} `
      + `${t.tick ?? '-'} = ${TICK_CATS.map((c) => t[c] ?? '-').join(' + ')} | ${t.floor ?? '-'}`.padEnd(78)
      + `  ${`${s.workerBusyMsPerS} (${s.tickMsPerS})`.padEnd(16)}  ${String(s.memory.workerHeapMB).padEnd(7)}  ${s.memory.engineMiB}`)
  }
  L.push('')
  for (const c of rep.setup) if (!c.pass) L.push(`FAIL [setup] ${c.name}: ${c.detail}`)
  for (const c of rep.checks) L.push(`${c.pass ? 'PASS' : 'FAIL'} [cpu] ${c.name}: ${c.detail}`)
  if (rep.offline) L.push(`offline guard (stages/_pred/cpu.json): ${rep.offline.pass ? 'PASS' : 'FAIL'} ${rep.offline.checks.filter((c) => c.metric === 'usPerTick').map((c) => `${c.scenario} x${c.ratio}`).join(', ')}`)
  L.push(`${rep.pass ? 'S5 PASS' : 'S5 FAIL'}${rep.headless ? ' (HEADLESS: proves the runner, not the cost)' : ''}`)
  return L.join('\n')
}

// ------------------------------------------------------------------ live
async function live() {
  const imp = (f) => import(pathToFileURL(path.join(ROOT, 'bevy-drive', f)).href)
  const lib = await imp('lib.mjs')
  const headless = has('--headless')
  const vsync = has('--vsync')
  const variants = opt('--variants', 'B').split(',')
  const fpsList = opt('--fps', '60').split(',').map(Number)
  const repeats = Number(opt('--repeats', 2))
  const rounds = Number(opt('--rounds', 1))
  const interval = Number(opt('--interval', 100))
  const profile = !has('--no-profile')
  // precise coverage counts every onUpdate call (the only tick count for C, which is not the movement controller)
  // but it deoptimizes the worker's code once and keeps feedback vectors: off unless asked
  const coverage = has('--coverage')
  const engineSha = opt('--engine-sha', 'c9b868f6c')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const out = path.resolve(opt('--out', path.join(ROOT, 'traces/stages', `S5-cpu-${headless ? 'headless-' : ''}${stamp}`)))
  mkdirSync(out, { recursive: true })
  const up = async (u) => { try { return (await fetch(u)).ok } catch { return false } }
  if (!(await up('http://localhost:5173/'))) { say('FAIL setup: dev server http://localhost:5173 is not up'); process.exit(2) }
  const meta = { headless, vsync, engineSha, fps: fpsList, repeats, rounds, interval, profile, coverage, variants: {}, setup: [], startedAt: new Date().toISOString() }
  for (const v of variants) {
    const V = VARIANTS[v]
    if (!(await up(`${V.portable}/about`))) { say(`FAIL setup: ${v} scene ${V.portable} is not up (see README.txt "servers")`); process.exit(2) }
    const served = JSON.parse(readFileSync(path.join(ROOT, V.served), 'utf8'))
    meta.variants[v] = { ...V, hash: served.hash, gameJsSha256: served.gameJsSha256, sceneRev: served.sceneRev ?? served.head, sceneSrc: served.sceneSrc ?? null }
  }
  writeFileSync(path.join(out, 'meta.json'), JSON.stringify(meta, null, 1))
  const chromeArgs = vsync ? [] : ['--disable-gpu-vsync', '--disable-frame-rate-limit']
  for (let round = 1; round <= rounds; round++) {
    for (const v of variants) {
      const V = meta.variants[v]
      const url = `${BASE_URL}&portables=${encodeURIComponent(V.portable)}`
      say(`== ${v} (${V.label}) round ${round}: ${url}`)
      const driver = await lib.start({ url, headless, guestFirst: true, keepWorkers: /sandbox_worker/, args: chromeArgs })
      try {
        const con = (l, t = 60_000) => driver.console(l, { timeout: t })
        await lib.waitFor(async () => JSON.parse(await con('/world_state')).inWorld, { timeout: 180_000, what: 'inWorld' })
        // ---- preflight
        let liveScenes = ''
        await lib.waitFor(async () => { liveScenes = String(await con('/live_scenes')); return liveScenes.includes(V.hash) },
          { timeout: 120_000, what: `${v}'s scene in /live_scenes` }).catch(() => {})
        const scenes = liveScenes.split(/\r?\n/).map((l) => l.match(/^(.*) \[([^,\]]+)((?:, \w+)*)\]$/)).filter(Boolean)
          .map(([, title, hash, flags]) => ({ title, hash, portable: /portable/.test(flags), broken: /broken/.test(flags) }))
        const mine = scenes.find((s) => s.hash === V.hash)
        const others = scenes.filter((s) => s.hash !== V.hash && /basic ?controller/i.test(s.title))
        const perf0 = JSON.parse(await con('/performance_state'))
        const pre = [
          { name: `${v} scene`, pass: !!mine && mine.portable && !mine.broken && !others.length,
            detail: mine ? `${mine.title} [${mine.hash.slice(0, 28)}...]${mine.broken ? ' BROKEN' : ''}${others.length ? `; also ${others.map((s) => s.hash).join(', ')}` : ''}`
              : `not in /live_scenes: ${liveScenes.replace(/\r?\n/g, ' | ').slice(0, 300)}` },
          { name: `${v} engine build`, pass: String(perf0.version).includes(engineSha), detail: `${perf0.version}` },
        ]
        // ---- the scene's worker: its scene script defines the marker function (best-effort coverage needs no setup)
        let worker = null, scene = null
        await lib.waitFor(async () => {
          for (const w of driver.workers()) {
            const cov = await within(driver.workerSend(w.sessionId, 'Profiler.getBestEffortCoverage'), 10_000).catch(() => null)
            const s = cov?.result.find((s) => s.functions.some((f) => f.functionName === V.marker))
            if (s) {
              const onUpd = s.functions.find((f) => f.functionName === 'onUpdate')
              worker = w
              scene = { scriptId: s.scriptId, url: s.url, onUpdateOffset: onUpd?.ranges[0].startOffset ?? null }
              return true
            }
          }
          return false
        }, { timeout: 60_000, what: `the worker running ${V.marker}` }).catch(() => {})
        pre.push({ name: `${v} scene worker`, pass: !!worker, detail: worker ? `${driver.workers().length} workers kept; scene script ${scene.scriptId}` : `none of ${driver.workers().length} workers runs ${V.marker}` })
        for (const c of pre) say(`${c.pass ? 'PASS' : 'FAIL'} [setup] ${c.name}: ${c.detail}`)
        meta.setup.push(...pre.map((c) => ({ ...c, round })))
        writeFileSync(path.join(out, `preflight-${v}-r${round}.json`), JSON.stringify({ liveScenes, version: perf0.version, workers: driver.workers(), scene, pre }, null, 1))
        if (pre.some((c) => !c.pass)) { say(`${v}: preflight failed, no runs`); continue }
        // where the scene's own src sits in the script V8 runs (the Debugger has its source, as V8 numbers its lines)
        const ws = (m, p) => driver.workerSend(worker.sessionId, m, p)
        await ws('Debugger.enable').catch(() => {})
        const src = await ws('Debugger.getScriptSource', { scriptId: scene.scriptId }).catch(() => null)
        await ws('Debugger.disable').catch(() => {})
        if (src?.scriptSource) {
          scene.srcRanges = srcRanges(src.scriptSource)
          scene.scriptBytes = src.scriptSource.length
        }
        say(`${v}: scene script ${scene.scriptId}, ${scene.scriptBytes} chars, src/ sections ${JSON.stringify(scene.srcRanges)}`)
        const located = { name: `${v} scene src located`, pass: !!scene.srcRanges?.length, detail: `${scene.srcRanges?.length ?? 0} src/ sections`, round }
        say(`${located.pass ? 'PASS' : 'FAIL'} [setup] ${located.name}: ${located.detail}`)
        meta.setup.push(located)
        await driver.appSend('Performance.enable', { timeMode: 'threadTicks' }).catch(() => {})
        await ws('Profiler.enable')
        await ws('Profiler.setSamplingInterval', { interval })
        if (coverage) await ws('Profiler.startPreciseCoverage', { callCount: true, detailed: false })
        // C's own tick counter (empty-scene/src/index.ts), on the worker global; undefined for A/B
        const sceneCounter = async () => (await ws('Runtime.evaluate', { expression: 'self.__s5Ticks', returnByValue: true }).catch(() => null))?.result?.value
        const onUpdateCount = (cov) => cov.result.find((s) => String(s.scriptId) === String(scene.scriptId))
          ?.functions.find((f) => f.functionName === 'onUpdate')?.ranges[0].count ?? 0
        // ---- runs
        const play = async (sc, fps, repeat, record) => {
          await con('/movement_trace stop').catch(() => {})
          JSON.parse(await con(`/movement_trace play --fps ${fps} --dt real --repeat ${repeat} --input keys ${JSON.stringify(sc)}`))
          let started = false, t0 = 0, perfBefore = null, ctr0 = null
          const deadline = Date.now() + 120_000
          for (;;) {
            const st = JSON.parse(await con('/movement_trace status'))
            if (record && !started && (st.phase === 'running' || st.phase === 'done')) {
              started = true
              if (coverage) await ws('Profiler.takePreciseCoverage') // resets the counts
              ctr0 = await sceneCounter()
              if (profile) await ws('Profiler.start')
              perfBefore = Object.fromEntries((await driver.appSend('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
              t0 = Date.now()
            }
            if (st.phase === 'done') break
            if (st.phase === 'failed') throw new Error(`run failed: ${st.error}`)
            if (Date.now() > deadline) { await con('/movement_trace stop'); throw new Error(`timed out in ${st.phase}`) }
            await lib.sleep(st.phase === 'running' ? 50 : 200)
          }
          if (!record) return null
          const windowMs = Date.now() - t0
          const prof = profile ? (await ws('Profiler.stop')).profile : null
          const ctr1 = await sceneCounter()
          const ticks = coverage ? onUpdateCount(await ws('Profiler.takePreciseCoverage')) : null
          const perfAfter = Object.fromEntries((await driver.appSend('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
          const heapAfter = await ws('Runtime.getHeapUsage').catch(() => null)
          const perfState = JSON.parse(await con('/performance_state'))
          return { windowMs, prof, ticks, counterTicks: typeof ctr0 === 'number' && typeof ctr1 === 'number' ? ctr1 - ctr0 : null, perfBefore, perfAfter, heapAfter, perfState, text: await con('/movement_trace fetch', 120_000) }
        }
        await play(WARMUP, fpsList[0], 0, false)
        for (const fps of fpsList) {
          for (let r = 1; r <= repeats; r++) {
            const res = await play(SCENARIO, fps, r, true)
            const base = `${v}__fps${fps}__rd${round}__r${r}`
            writeFileSync(path.join(out, `${base}.jsonl`), res.text)
            if (res.prof) writeFileSync(path.join(out, `${base}.cpuprofile`), JSON.stringify(res.prof))
            const raw = { variant: v, fps, repeat: r, round, trace: `${base}.jsonl`, profile: res.prof ? `${base}.cpuprofile` : null,
              scene, ticks: res.ticks, counterTicks: res.counterTicks, windowMs: res.windowMs, perfBefore: res.perfBefore, perfAfter: res.perfAfter,
              heapAfter: res.heapAfter, perfState: res.perfState }
            writeFileSync(path.join(out, `raw-${base}.json`), JSON.stringify(raw, null, 1))
            const tr = traceStats(res.text)
            say(`${v}@${fps} r${r}: ${tr.frames} frames, fps ${tr.fps}, p95 ${tr.frameMs.p95} ms, share ${tr.share}, replies ${tr.replies}, ticks (coverage ${res.ticks}, scene counter ${res.counterTicks}), window ${res.windowMs} ms`)
          }
        }
        if (coverage) await ws('Profiler.stopPreciseCoverage').catch(() => {})
      } catch (e) {
        say(`FAIL setup: ${v} run error ${e?.stack ?? e}`)
        meta.setup.push({ name: `${v} run`, pass: false, detail: String(e?.message ?? e), round })
      } finally {
        await driver.close()
      }
      writeFileSync(path.join(out, 'meta.json'), JSON.stringify(meta, null, 1))
    }
  }
  return out
}

// ------------------------------------------------------------------ main
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = opt('--analyze') ? path.resolve(opt('--analyze')) : await live()
  const report = opt('--analyze')
    ? analyzeDir(dir, { variants: opt('--variants')?.split(',') ?? null, reportDir: opt('--out') ? path.resolve(opt('--out')) : dir })
    : analyzeDir(dir)
  if (has('--write-baseline')) writeBaseline(report)
  if (!opt('--analyze')) {
    // a headless run proves the runner only: it never stands in for the real-client run gen-expect --diff compares with
    writeFileSync(path.join(HERE, report.headless ? 'last-run-headless.json' : 'last-run.json'), JSON.stringify(report, null, 1))
    if (report.pass && !report.headless) writeFileSync(path.join(HERE, 'last-pass.json'), JSON.stringify(report, null, 1))
  }
  process.exit(report.pass ? 0 : 1)
}
