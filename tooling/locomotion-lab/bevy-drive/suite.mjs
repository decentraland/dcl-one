const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Locomotion suite on the Bevy web client: engine-side scenario playback + per-frame trace (/movement_trace).
//
// One command (boots its own headless Chrome against the running dev server, lands at the test spot,
// runs every scenario x fps x repeat, writes traces, closes the browser):
//   node suite.mjs [--scenarios <dir|file>] [--fps 30,60,144] [--repeats 2] [--dt real|fixed]
//                  [--out <dir>] [--control] [--headed] [--url <url>] [--only <id-substring>[,...]] [--spawn x,y,z,yaw|none]
//                  [--base x,y|any] [--vsync] [--start still|placed]
// Inside a live session.mjs:  ./dc.sh run 'suite.mjs {"fps":[60],"repeats":1}'
//
// Files: <out>/<id>__fps<fps>__r<n>.jsonl (out = traces/bevy, or traces/bevy-fixeddt for --dt fixed).
// --start placed (args.start): /movement_trace play --start placed, t = 0 on the first grounded frame `settle` s after
// the placement wherever the player is (no still/at-spawn check, no respawn), for edge and slope spawns that slide.
// Default (unset or still): the recorder waits until the player stands still at the spawn.
// --control adds one run per fps of the first scenario with REAL CDP keys (/movement_trace --input external),
// written as <out>/control/<id>__fps<fps>__r1.jsonl, and prints its distance next to the injected runs'.
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = LAB
const SPAWN = '32,0,8,0' // scene-relative, facing north (default; --spawn overrides)
let BASE = [84, -6] // "Custom Fonts"; --base any skips the check (empty parcel = its own base)
export const URL =
  'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=86,-6'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function loadSuite(p) {
  const files = statSync(p).isDirectory()
    ? readdirSync(p).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(p, f))
    : [p]
  // scenario files may carry // comments
  const strip = (s) => s.replace(/^\s*\/\/.*$/gm, '').replace(/([,{\[]\s*)\/\/.*$/gm, '$1')
  return files.flatMap((f) => [JSON.parse(strip(readFileSync(f, 'utf8')))].flat())
}

async function con(driver, line, timeout = 60_000) {
  return driver.console(line, { timeout })
}

async function waitInWorld(driver, lib) {
  await lib.waitFor(async () => JSON.parse(await con(driver, '/world_state')).inWorld, {
    timeout: 180_000, what: 'inWorld',
  })
}

/** One run: play, poll status, fetch. Returns { status, text } or throws. */
async function runOnce(driver, scenario, { fps, dt, repeat, input = 'keys', onArmed, spawn = SPAWN, start }) {
  const json = JSON.stringify(scenario)
  // the base parcel comes from the scene the player stands in: retry until "Custom Fonts" is loaded
  let started
  for (let attempt = 0; ; attempt++) {
    started = JSON.parse(
      await con(driver, `/movement_trace play --fps ${fps} --dt ${dt} ${spawn && spawn !== 'none' ? `--spawn ${spawn} ` : ''}--repeat ${repeat} --input ${input} ${start && start !== 'still' ? `--start ${start} ` : ''}${json}`),
    )
    if (!BASE || (started.base[0] === BASE[0] && started.base[1] === BASE[1])) break
    await con(driver, '/movement_trace stop')
    if (attempt > 60) throw new Error(`scene base ${started.base} is not ${BASE}: the test scene did not load`)
    await sleep(1000)
  }
  // an engine without --start placed rejects the flag; one that ignored it would record a still start
  if (start && start !== 'still' && started.start !== start) {
    await con(driver, '/movement_trace stop')
    throw new Error(`the recorder did not take --start ${start}: reply ${JSON.stringify(started)}`)
  }
  const deadline = Date.now() + 90_000
  let armedSeen = false
  for (;;) {
    const st = JSON.parse(await con(driver, '/movement_trace status'))
    if (st.phase === 'armed' && onArmed && !armedSeen) {
      armedSeen = true
      await onArmed()
      continue
    }
    if (st.phase === 'done') {
      const text = await con(driver, '/movement_trace fetch', 120_000)
      return { status: st, text, started }
    }
    if (st.phase === 'failed') throw new Error(`run failed: ${st.error}`)
    if (Date.now() > deadline) {
      await con(driver, '/movement_trace stop')
      throw new Error(`run timed out in phase ${st.phase}`)
    }
    await sleep(st.phase === 'running' ? 100 : 200)
  }
}

// real keys for the control run: the scenario's step function from the driver, CDP Input.dispatchKeyEvent
const KEY_OF = { fwd: { 1: 'KeyW', '-1': 'KeyS' }, right: { 1: 'KeyD', '-1': 'KeyA' } }
function keysOf(ev) {
  const k = []
  if (ev.fwd) k.push(KEY_OF.fwd[ev.fwd])
  if (ev.right) k.push(KEY_OF.right[ev.right])
  if (ev.walk) k.push('ControlLeft')
  if (ev.sprint) k.push('ShiftLeft')
  if (ev.jump) k.push('Space')
  return k
}
async function playRealKeys(driver, lib, scenario) {
  const held = new Set()
  const t0 = performance.now()
  for (const ev of scenario.events) {
    const at = t0 + ev.t * 1000
    const left = at - performance.now()
    if (left > 17) await sleep(left - 16)
    while (performance.now() < at) {}
    const want = new Set(keysOf(ev))
    // modifiers first on press, last on release, as fingers do
    for (const k of [...held].filter((k) => !want.has(k))) { await lib.keyEvent(driver, k, false); held.delete(k) }
    for (const k of [...want].sort((a, b) => (b.includes('Left') ? 1 : 0) - (a.includes('Left') ? 1 : 0))) {
      if (!held.has(k)) { await lib.keyEvent(driver, k, true); held.add(k) }
    }
  }
  return held
}

export default async function suite(driver, args = {}, lib) {
  const {
    scenarios = path.join(ROOT, 'scenarios'), fps = [30, 60, 144], repeats = 2, dt = 'real',
    out = path.join(ROOT, 'traces', dt === 'fixed' ? 'bevy-fixeddt' : 'bevy'), control = false, only,
    warmup = true, spawn = SPAWN, start,
  } = args
  // importers (stage.mjs) pass base: null (any parcel) or [x, y]; the CLI sets BASE from --base
  if ('base' in args) BASE = args.base
  const suiteList = loadSuite(scenarios).filter((s) => !only || String(only).split(',').some((o) => s.id.includes(o)))
  mkdirSync(out, { recursive: true })
  await waitInWorld(driver, lib)
  lib.log({ animations: await con(driver, '/avatar_animations off') })
  const results = []
  if (warmup) {
    // the first run after loading can see a late movement scene: one throwaway run, which also
    // checks the movement scene moves the player at all
    // retried: on an empty parcel the avatar and the movement scene can arrive after inWorld
    const moves = suiteList[0].events.some((e) => e.fwd || e.right)
    for (let attempt = 1; ; attempt++) {
      const w = await runOnce(driver, suiteList[0], { fps: fps[0], dt, repeat: 0, spawn, start })
      lib.log({ warmup: w.status, attempt })
      if (w.status.distance > 0.01 || !moves) break
      if (attempt >= 6) throw new Error('the warm-up run did not move the player: is the movement scene loaded?')
      await sleep(10_000)
    }
  }
  for (const f of fps) {
    for (const scenario of suiteList) {
      for (let r = 1; r <= repeats; r++) {
        let res
        for (let attempt = 1; ; attempt++) {
          try { res = await runOnce(driver, scenario, { fps: f, dt, repeat: r, spawn, start }); break } catch (e) {
            lib.log({ scenario: scenario.id, fps: f, r, attempt, error: String(e.message ?? e) })
            if (attempt >= 3) throw e
          }
        }
        const file = path.join(out, `${scenario.id}__fps${f}__r${r}.jsonl`)
        writeFileSync(file, res.text)
        results.push(res.status)
        lib.log({ wrote: file, ...res.status })
      }
    }
    if (control) {
      const scenario = suiteList[0]
      const dir = path.join(out, 'control')
      mkdirSync(dir, { recursive: true })
      for (let r = 1; r <= repeats; r++) {
        let held
        const res = await runOnce(driver, scenario, {
          fps: f, dt, repeat: r, input: 'external', spawn, start,
          onArmed: async () => {
            await sleep(300)
            held = await playRealKeys(driver, lib, scenario)
          },
        })
        for (const k of held ?? []) await lib.keyEvent(driver, k, false)
        const file = path.join(dir, `${scenario.id}__fps${f}__r${r}.jsonl`)
        writeFileSync(file, res.text)
        results.push({ control: true, ...res.status })
        lib.log({ wrote: file, control: true, ...res.status })
      }
    }
  }
  await con(driver, '/avatar_animations on')
  return results
}

// --- CLI ---
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2)
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d }
  const lib = await import(pathToFileURL(path.join(ROOT, 'bevy-drive', 'lib.mjs')).href)
  const args = {
    scenarios: opt('--scenarios', path.join(ROOT, 'scenarios')),
    fps: opt('--fps', '30,60,144').split(',').map(Number),
    repeats: Number(opt('--repeats', '2')),
    dt: opt('--dt', 'real'),
    control: argv.includes('--control'),
    only: opt('--only'),
    spawn: opt('--spawn', SPAWN),
    start: opt('--start'),
  }
  if (opt('--out')) args.out = opt('--out')
  if (opt('--base') === 'any') BASE = null
  else if (opt('--base')) BASE = opt('--base').split(',').map(Number)
  const driver = await lib.start({
    url: opt('--url', URL), headless: !argv.includes('--headed'), guestFirst: true,
    // --vsync: honest run in a visible browser (no vsync / frame-limit overrides)
    args: argv.includes('--vsync') ? [] : ['--disable-gpu-vsync', '--disable-frame-rate-limit'],
  })
  let code = 0
  try {
    const results = await suite(driver, args, lib)
    lib.log({ done: results.length })
  } catch (e) {
    lib.log({ error: String(e?.stack ?? e) })
    code = 1
  } finally {
    await driver.close()
  }
  process.exit(code)
}
