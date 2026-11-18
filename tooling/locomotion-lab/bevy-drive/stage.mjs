const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// One staged real-client suite: run suite.mjs on the stage's scenarios only, analyze, check against expect.json.
//
//   node bevy-drive/stage.mjs <stage-dir> [--out <dir>] [--headless] [--no-vsync] [--fps 60] [--repeats n]
//                                         [--url <url>] [--engine-sha <sha>] [--preflight-only]
//   node bevy-drive/stage.mjs <stage-dir> --traces <dir> [--engine-sha <sha>]     # dry run: check existing traces only
//
// Live mode needs the dev server (:5173, engine built from this commit) and the local scene (:8010,
// bevy-drive/serve-local-scene.sh start). It boots its own Chrome (headed + vsync by default, as the clean
// real-dt reference traces; keep the window in front), then PREFLIGHT before any run:
//   /live_scenes lists the served scene's hash (local-scene/served.json, written by serve-local-scene.sh) as a
//   portable, not broken, and no other "Basic Controller" (basiccontroller.dcl.eth is bafk..., the local one b64-...).
//   /list_portables cannot prove it: it hides startup portables (parent_scene None), so it always says
//   "no portables running" for ?portables= scenes, local or deployed.
//   /performance_state version contains the engine sha (the engine is this commit's build),
// writes <out>/preflight.json, stops on a preflight failure (or after preflight with --preflight-only: exit 0/1,
// no run, no last-run.json), otherwise runs the suite into <out>.
// expect.suite.start 'placed' runs every scenario with /movement_trace play --start placed (t = 0 on the first grounded
// frame `settle` s after the placement, wherever the player is); unset = the recorder's still-at-the-spawn start.
// Then CHECK (both modes): every trace of the stage's scenarios x fps, per trace:
//   setup  - input mismatch frames 0, measured fps >= 75 % of target, header client_version has the engine sha;
//   model  - each expect.json check: abs (|v - expect| <= tol), max (v <= expect), min, eq, range (lo..hi),
//            in (a string value in the expect list);
//            with expect.replay, replay.* checks: harness/candidates/scratch-tools/replay-check.ts per run.
// Double jump (expect.dj, stages/S3-dj-60): the dj.* metrics of every run come from
//   harness/candidates/scratch-tools/dj-stage.ts check (harness/lib/dj.ts on the trace's kinematics: the Bevy recorder
//   has no jump count or glide state). An airborne press is classified (air / buffered / glide / lost), never scored
//   as a missed ground jump; the stage checks only dj.* metrics. With expect.replay.tool 'dj' the same call replays
//   each run (replay.maxDv, replay.dj.open = the real outcome, replay.dj.<metric> within tol).
// Prints PASS/FAIL per check, writes <out>/report.json and <stage>/last-run.json (+ last-pass.json when all pass).
// Exit 0 all pass, 1 any FAIL, 2 usage / missing servers.
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = LAB
const imp = (f) => import(pathToFileURL(path.join(ROOT, 'bevy-drive', f)).href)
const { analyze, jumpMetrics } = await imp('analyze.mjs')

const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d }
const stageDir = path.resolve(argv[0] ?? '')
if (!argv[0] || !existsSync(path.join(stageDir, 'expect.json'))) {
  console.log('usage: node bevy-drive/stage.mjs <stage-dir with expect.json> [--traces <dir>] [suite options]')
  process.exit(2)
}
const expect = JSON.parse(readFileSync(path.join(stageDir, 'expect.json'), 'utf8'))
const stageName = path.basename(stageDir)
const engineSha = opt('--engine-sha', expect.engineSha)
const fpsList = (opt('--fps') ?? expect.suite.fps.join(',')).split(',').map(Number)
const scenarioIds = readdirSync(path.join(stageDir, 'scenarios')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const dryDir = opt('--traces')
const out = path.resolve(dryDir ?? opt('--out', path.join(ROOT, 'traces', 'stages', `${stageName}-${stamp}`)))
// a dry run never writes into the traces it checks
const repDir = dryDir ? path.resolve(opt('--out', path.join(ROOT, 'traces', 'stages', `dry-${stageName}-${stamp}`))) : out
const say = (s) => console.log(s)

// ------------------------------------------------------------------ live run
let preflight = null
if (!dryDir) {
  const up = async (u, init) => { try { return (await fetch(u, init)).ok } catch { return false } }
  if (!(await up('http://localhost:5173/'))) { say('FAIL setup: dev server http://localhost:5173 is not up'); process.exit(2) }
  if (expect.portable && !(await up(`${expect.portable}/about`))) {
    say(`FAIL setup: local scene ${expect.portable}/about is not up (bash bevy-drive/serve-local-scene.sh start)`); process.exit(2)
  }
  mkdirSync(out, { recursive: true })
  const lib = await imp('lib.mjs')
  const { default: suite } = await imp('suite.mjs')
  const headed = expect.suite.headed && !argv.includes('--headless')
  const vsync = expect.suite.vsync && !argv.includes('--no-vsync')
  const url = opt('--url', expect.url)
  say(`stage ${stageName}: ${scenarioIds.length} scenario(s) x fps ${fpsList} -> ${out}`)
  const driver = await lib.start({
    url, headless: !headed, guestFirst: true,
    args: vsync ? [] : ['--disable-gpu-vsync', '--disable-frame-rate-limit'],
  })
  let code = 0
  try {
    const con = (l) => driver.console(l, { timeout: 60_000 })
    await lib.waitFor(async () => JSON.parse(await con('/world_state')).inWorld, { timeout: 180_000, what: 'inWorld' })
    // startup scenes resolve after inWorld: wait for /live_scenes to list a "Basic Controller" portable
    const served = expect.portable ? JSON.parse(readFileSync(path.join(ROOT, 'local-scene', 'served.json'), 'utf8')) : null
    let live = ''
    await lib.waitFor(async () => { live = String(await con('/live_scenes')); return /^Basic Controller \[/im.test(live) },
      { timeout: 90_000, what: 'a running movement scene' }).catch(() => {})
    const perf = JSON.parse(await con('/performance_state'))
    let movement = null
    try { movement = JSON.parse(await con('/movement_state')) } catch {}
    // evidence only (the driver keeps the last 300 console lines): the engine's own startup-scene lines
    const engineLog = driver.consoleMessages().map((m) => m.text)
      .filter((t) => /added startup scene from|using active entity 0,0|failed to load startup scene/.test(t))
      .map((t) => t.replace(/%c/g, '').replace(/ color:.*$/, ''))
    preflight = { url, liveScenes: live, served: served && { url: served.url, hash: served.hash, title: served.title, verifiedAt: served.verifiedAt },
      listPortables: String(await con('/list_portables')), version: perf.version, movementState: movement, engineLog, at: new Date().toISOString() }
    writeFileSync(path.join(out, 'preflight.json'), JSON.stringify(preflight, null, 1))
    const pre = preflightChecks(preflight)
    for (const c of pre) say(`${c.pass ? 'PASS' : 'FAIL'} [setup] ${c.name}: ${c.detail}`)
    if (pre.some((c) => !c.pass)) {
      say('preflight failed: no runs made'); code = 1
    } else if (argv.includes('--preflight-only')) {
      say('PREFLIGHT PASS (--preflight-only: no runs)')
    } else {
      await suite(driver, {
        scenarios: path.join(stageDir, 'scenarios'), fps: fpsList, repeats: Number(opt('--repeats', expect.suite.repeats)),
        dt: expect.suite.dt, out, base: expect.suite.base === 'any' ? null : expect.suite.base,
        spawn: expect.suite.spawn, start: expect.suite.start,
      }, lib)
    }
  } catch (e) {
    say(`FAIL setup: run error ${e?.stack ?? e}`); code = 1
  } finally {
    await driver.close()
  }
  if (argv.includes('--preflight-only')) process.exit(code)
  if (code) { writeReport([], [{ name: 'preflight/run', pass: false }]); process.exit(1) }
}

// /live_scenes lines: "<title> [<hash>[, portable][, broken]]"
function preflightChecks(p) {
  const local = expect.portable
  const scenes = p.liveScenes.split(/\r?\n/).map((l) => l.match(/^(.*) \[([^,\]]+)((?:, \w+)*)\]$/)).filter(Boolean)
    .map(([, title, hash, flags]) => ({ title, hash, portable: /portable/.test(flags), broken: /broken/.test(flags) }))
  const want = p.served?.hash
  const mine = scenes.find((s) => s.hash === want)
  const others = scenes.filter((s) => s.hash !== want && /basic ?controller/i.test(s.title))
  const servedOk = !!local && p.served?.url === local
  return [
    { name: 'local movement scene', pass: servedOk && !!mine && mine.portable && !mine.broken && !others.length,
      detail: !servedOk ? `local-scene/served.json url ${p.served?.url} != expect.portable ${local}`
        : !mine ? `served hash ${want?.slice(0, 24)}... not in /live_scenes: ${p.liveScenes.replace(/\r?\n/g, ' | ').slice(0, 300)}`
        : `${mine.title} [${mine.hash.slice(0, 24)}...]${mine.portable ? ' portable' : ' NOT portable'}${mine.broken ? ' BROKEN' : ''}`
          + (others.length ? `; also running: ${others.map((s) => `${s.title} [${s.hash}]`).join(', ')}` : '; no other Basic Controller') },
    { name: 'engine build', pass: !!engineSha && String(p.version).includes(engineSha), detail: `version ${p.version}, want ${engineSha}` },
  ]
}

// ------------------------------------------------------------------ check
const files = existsSync(out) ? readdirSync(out).filter((f) => f.endsWith('.jsonl')) : []
const pick = (id, fps) => files.filter((f) => f.startsWith(`${id}__fps${fps}__r`)).sort()

function rowOf(text, id) {
  const row = analyze(text)
  const lines = text.trim().split('\n').map((l) => JSON.parse(l))
  const header = lines[0]
  const frames = lines.filter((l) => l.type === 'frame')
  row.clientVersion = header.client_version
  // reverse overshoot (harness metric): forward progress after the first fwd>0 -> fwd<0 flip
  const p0 = header.extra?.start_pos ?? frames[0].pos
  const rel = (f) => [f.pos[0] - p0[0], f.pos[2] - p0[2]]
  const rev = frames.findIndex((f, i) => i > 0 && frames[i - 1].in.fwd > 0 && f.in.fwd < 0)
  if (rev > 0) {
    const [bx, bz] = rel(frames[rev - 1]); const d = Math.hypot(bx, bz) || 1
    row.over = Math.max(0, ...frames.slice(rev).map((f) => { const [x, z] = rel(f); return ((x - bx) * bx + (z - bz) * bz) / d }))
  }
  if (frames.some((f) => f.in.jump)) {
    // contact convention (flat ground): grounded = at the start height, as the harness and the Unity traces
    const g0 = p0[1]
    // expect.groundedEps: per-scenario grounded height (harness/lib/jump.ts SCENARIO_GROUND_EPS), else contact 1e-4
    const eps = expect.groundedEps?.[id] ?? 1e-4
    const fr = expect.grounded === 'contact' ? frames.map((f) => ({ ...f, grounded: f.pos[1] - g0 <= eps })) : frames
    const speed = fr.map((f, i) => (i === 0 || f.dt <= 0 ? 0 : Math.hypot(f.pos[0] - fr[i - 1].pos[0], f.pos[2] - fr[i - 1].pos[2]) / f.dt))
    Object.assign(row, jumpMetrics(fr, speed))
  }
  ;(row.jumps ?? []).forEach((j, k) => {
    for (const [key, v] of Object.entries(j)) row[`jump${k + 1}.${key}`] = v
    if (k > 0) row[`jump${k + 1}.gapFromPrevLand`] = j.takeoffT != null && row.jumps[k - 1].landT != null
      ? +(j.takeoffT - row.jumps[k - 1].landT).toFixed(4) : null
  })
  return row
}

const results = []
const setup = []
const rowsByFile = {}
// double jump: one dj-stage.ts call for every trace of the stage (and its replay with expect.replay.tool 'dj')
const djByFile = {}
if (expect.dj) {
  const { execFileSync } = await import('node:child_process')
  const all = fpsList.flatMap((fps) => scenarioIds.flatMap((id) => pick(id, fps)))
  if (all.length) {
    try {
      const replayScene = expect.replay?.tool === 'dj' ? ['--scene', path.resolve(ROOT, '../..', expect.replay.scene)] : []
      execFileSync(process.execPath, [path.join(ROOT, 'harness/node_modules/tsx/dist/cli.mjs'), path.join(ROOT, expect.dj.tool),
        'check', ...replayScene, ...all.map((f) => path.join(out, f))], { encoding: 'utf8', cwd: ROOT, maxBuffer: 64 << 20 })
        .trim().split('\n').map((l) => JSON.parse(l)).forEach((r) => { djByFile[r.file] = r })
    } catch (e) {
      setup.push({ name: 'dj', pass: false, detail: `dj-stage.ts check failed: ${String(e.message).split('\n')[0]}` })
    }
  }
}
const f4 = (x) => (typeof x === 'number' ? +x.toFixed(4) : x)
for (const fps of fpsList) {
  for (const id of scenarioIds) {
    const fs_ = pick(id, fps)
    if (!fs_.length) { setup.push({ name: `${id}@${fps} trace`, pass: false, detail: 'MISSING' }); continue }
    for (const f of fs_) {
      const row = rowOf(readFileSync(path.join(out, f), 'utf8'), id)
      Object.assign(row, djByFile[f]?.real ?? {})
      rowsByFile[f] = { row, id, fps }
      const tag = `${id}@${fps} r${row.repeat}`
      setup.push({ name: `${tag} input mismatch`, pass: row.mismatch === expect.validity.mismatch, detail: `${row.mismatch}` })
      setup.push({ name: `${tag} fps`, pass: row.fpsMeasured >= expect.validity.minFpsRatio * fps, detail: `${row.fpsMeasured} (target ${fps})` })
      setup.push({ name: `${tag} engine`, pass: !engineSha || String(row.clientVersion).includes(engineSha), detail: `${row.clientVersion}` })
      for (const c of expect.checks.filter((c) => c.scenario === id && c.fps === fps)) {
        const v = row[c.metric]
        let pass
        if (c.kind === 'in') pass = c.expect.includes(v)
        else if (typeof v !== 'number') pass = false
        else if (c.kind === 'abs') pass = Math.abs(v - c.expect) <= c.tol + 1e-9
        else if (c.kind === 'max') pass = v <= c.expect + 1e-9
        else if (c.kind === 'min') pass = v >= c.expect - 1e-9
        else if (c.kind === 'eq') pass = v === c.expect
        else if (c.kind === 'range') pass = v >= c.lo && v <= c.hi
        const want = c.kind === 'abs' ? `${c.expect} +- ${c.tol}` : c.kind === 'range' ? `${c.lo}..${c.hi}`
          : c.kind === 'in' ? `one of ${c.expect.map((x) => `"${x}"`).join(' | ')}`
          : `${{ max: '<=', min: '>=', eq: '==' }[c.kind]} ${c.expect}`
        const pred = c.kind === 'in' && c.predicted && typeof c.predicted === 'object'
          ? Object.entries(c.predicted).map(([k, n]) => `${k} x${n}`).join(' | ') : c.predicted
        results.push({ scenario: id, fps, repeat: row.repeat, metric: c.metric, value: f4(v ?? null), want, pass,
          predicted: pred, unity: Array.isArray(c.unity) ? c.unity.join(' / ') : c.unity, file: f })
      }
    }
  }
}

// Per-run replay (expect.replay, stages/S0-investigation.txt): the harness replays the scene on each run's own frame
// times, consumed input and answer schedule; the run must match it frame by frame (vel_requested within maxDv) and
// per metric (|real - replay| <= tol). This is the exact prediction for that run; the range checks above only bound
// the release-phase spread.
if (expect.replay?.tool === 'dj') {
  // double-jump replay: from the dj-stage.ts call above
  for (const [f, { row, id, fps }] of Object.entries(rowsByFile)) {
    const rep = djByFile[f]
    if (!rep?.replay) { setup.push({ name: `${id}@${fps} r${row.repeat} replay`, pass: false, detail: 'no replay' }); continue }
    results.push({ scenario: id, fps, repeat: row.repeat, metric: 'replay.maxDv', value: rep.maxDv,
      want: `<= ${expect.replay.maxDv} (off frames ${rep.off}, reply share ${rep.share}, d0 ${rep.d0}, first ${rep.first}, phase ${rep.phase}, maxDy ${rep.maxDy})`,
      pass: rep.maxDv !== null && rep.maxDv <= expect.replay.maxDv, file: f })
    results.push({ scenario: id, fps, repeat: row.repeat, metric: 'replay.dj.open', value: row['dj.open'],
      want: `"${rep.replay['dj.open']}"`, pass: row['dj.open'] === rep.replay['dj.open'], predicted: rep.replay['dj.open'], file: f })
    for (const [m, tol] of Object.entries(expect.replay.tol)) {
      const real = row[`dj.${m}`], pred = rep.replay[`dj.${m}`]
      if (typeof real !== 'number' && typeof pred !== 'number') continue
      results.push({ scenario: id, fps, repeat: row.repeat, metric: `replay.dj.${m}`, value: f4(real ?? null),
        want: `${f4(pred ?? null)} +- ${tol}`, pass: typeof real === 'number' && typeof pred === 'number' && Math.abs(real - pred) <= tol + 1e-9,
        predicted: f4(pred ?? null), file: f })
    }
  }
} else if (expect.replay && Object.keys(rowsByFile).length) {
  const { execFileSync } = await import('node:child_process')
  const files = Object.keys(rowsByFile)
  let lines = []
  try {
    // expect.replay.tool: 'jump' = jump-replay-check.ts (S3: all three axes, jump metrics), default replay-check.ts
    const tool = expect.replay.tool === 'jump' ? 'jump-replay-check.ts' : 'replay-check.ts'
    lines = execFileSync(process.execPath, [path.join(ROOT, 'harness/node_modules/tsx/dist/cli.mjs'),
      path.join(ROOT, 'harness/candidates/scratch-tools', tool), path.resolve(ROOT, '../..', expect.replay.scene),
      ...files.map((f) => path.join(out, f))], { encoding: 'utf8', cwd: ROOT,
      env: { ...process.env, GROUNDED_EPS: JSON.stringify(expect.groundedEps ?? {}) } }).trim().split('\n').map((l) => JSON.parse(l))
  } catch (e) {
    setup.push({ name: 'replay', pass: false, detail: `replay-check failed: ${String(e.message).split('\n')[0]}` })
  }
  const KEY = { stopDistPos: 'stopD', stopT: 'stopT', heldDist: 'held', peakSpeed: 'peak', totalDist: 'total', over: 'over' }
  lines.forEach((rep, k) => {
    const f = files[k]
    const { row, id, fps } = rowsByFile[f]
    results.push({ scenario: id, fps, repeat: row.repeat, metric: 'replay.maxDv', value: rep.maxDv,
      want: `<= ${expect.replay.maxDv} (off frames ${rep.off}, reply share ${rep.share}, d0 ${rep.d0}, first ${rep.first}, phase ${rep.phase})`,
      pass: rep.maxDv !== null && rep.maxDv <= expect.replay.maxDv, file: f })
    // jump replay: every metric the replay reports (airSegments, jumpN.<metric>), tol by the part after the dot
    const pairs = expect.replay.tool === 'jump'
      ? Object.keys(rep.metrics ?? {}).map((m) => [m, m, expect.replay.tol[m.split('.').pop()]]).filter(([, , t]) => t != null)
      : Object.entries(expect.replay.tol).map(([metric, tol]) => [metric, KEY[metric], tol])
    for (const [metric, key, tol] of pairs) {
      const real = row[metric], pred = rep.metrics?.[key]
      if (typeof real !== 'number' || typeof pred !== 'number') continue
      results.push({ scenario: id, fps, repeat: row.repeat, metric: `replay.${metric}`, value: f4(real),
        want: `${f4(pred)} +- ${tol}`, pass: Math.abs(real - pred) <= tol + 1e-9, predicted: f4(pred), file: f })
    }
  })
}

function writeReport(res, set) {
  const report = { stage: expect.stage, traces: out, dryRun: !!dryDir, engineSha, preflight, setup: set, results: res,
    pass: set.every((c) => c.pass) && res.every((r) => r.pass), at: new Date().toISOString() }
  mkdirSync(repDir, { recursive: true })
  writeFileSync(path.join(repDir, 'report.json'), JSON.stringify(report, null, 1))
  if (!dryDir) {
    writeFileSync(path.join(stageDir, 'last-run.json'), JSON.stringify(report, null, 1))
    if (report.pass) copyFileSync(path.join(stageDir, 'last-run.json'), path.join(stageDir, 'last-pass.json'))
  }
  return report
}

for (const c of setup) if (!c.pass || argv.includes('--verbose')) say(`${c.pass ? 'PASS' : 'FAIL'} [setup] ${c.name}: ${c.detail}`)
const setupFails = setup.filter((c) => !c.pass).length
if (!setupFails) say(`PASS [setup] ${setup.length} trace checks (input mismatch, fps, engine build)`)
for (const r of results) {
  say(`${r.pass ? 'PASS' : 'FAIL'} [model] ${r.scenario}@${r.fps} r${r.repeat} ${r.metric} = ${r.value}  want ${r.want}`
    + `  (harness ${r.predicted ?? '-'}, unity ${r.unity ?? '-'})`)
}
const report = writeReport(results, setup)
const modelFails = results.filter((r) => !r.pass).length
say(`${report.pass ? 'STAGE PASS' : 'STAGE FAIL'} ${stageName}: model ${results.length - modelFails}/${results.length} pass, `
  + `setup ${setup.length - setupFails}/${setup.length} pass${dryDir ? ' (dry run, no preflight)' : ''}; report ${path.join(repDir, 'report.json')}`)
process.exit(report.pass ? 0 : 1)
