// Records a camera suite on the Bevy web client: each scenario at each level, frame rate and
// repeat, with the measurement build's /movement_trace recorder, into a run directory the
// analyzer reads (<out>/<level>/bevy/<id>__fps<N>__r<k>.jsonl).
//
//   node tooling/camera-parity/bevy/run-suite.mjs --suite look|fov|<dir> --out <run dir>
//        [--levels first,third,drone] [--fps 60] [--repeats 2] [--spawn 64,0,52,0] [--url <url>]
//        [--web-app <dir> [--web-port 0]] [--headless] [--no-vsync] [--engine-sha <sha>]
//        [--only <id>[,...]] [--preflight-only]
//
// Opens the dev server's page (default: localhost:5173, a guest on the Locomotion Track) with an
// engine built from this branch, or, with --web-app, serves a built web app folder (a CI run's
// bevy-explorer-web-<sha> artifact, or `make web`'s dist/web) on loopback and opens that; its
// build-info.json then gives --engine-sha unless one is passed. Reference runs are headed with
// vsync, the window in front: a hidden or covered window renders slower. --no-vsync lifts the
// display's frame cap, for a frame rate the display's refresh does not divide.
//
// Before any run it checks (written to <out>/bevy-preflight.json): the player is in the world on
// the track; no text field holds the keyboard (the chat field the HUD focuses on arrival is
// released with Escape); /movement_trace and /camera_state answer (an engine without the
// measurement build has no recorder); with --engine-sha, /performance_state's version names that
// commit. Exit 0 when every run was recorded, 1 on a failure, 2 on bad arguments.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { LEVELS, TRACK, levelsOf, loadSuite, log, parseArgs, sleep, waitFor } from '../common.mjs'
import { DEFAULT_URL, con, json, releaseKeyboard, serveWebApp, start } from './lib.mjs'

/** One run: play, poll its status, fetch its trace. */
async function runOnce(driver, scenario, { fps, repeat, spawn, base }) {
  let started
  // the base parcel comes from the scene the player stands in: wait for the track to load
  for (let attempt = 0; ; attempt++) {
    started = await json(driver, `/movement_trace play --fps ${fps} --dt real --spawn ${spawn} --repeat ${repeat} ${JSON.stringify(scenario)}`)
    if (!base || (started.base?.[0] === base[0] && started.base?.[1] === base[1])) break
    await con(driver, '/movement_trace stop')
    if (attempt > 60) throw new Error(`scene base ${started.base} is not ${base}: the track did not load`)
    await sleep(1000)
  }
  const deadline = Date.now() + (scenario.settle + scenario.duration) * 1000 + 90_000
  for (;;) {
    const st = await json(driver, '/movement_trace status')
    if (st.phase === 'done') return { status: st, text: await con(driver, '/movement_trace fetch', 120_000) }
    if (st.phase === 'failed') throw new Error(`run failed: ${st.error}`)
    if (Date.now() > deadline) {
      await con(driver, '/movement_trace stop')
      throw new Error(`run timed out in phase ${st.phase}`)
    }
    await sleep(st.phase === 'running' ? 100 : 200)
  }
}

/** Switch the player camera to `level` and wait until it is in effect and done blending. */
async function setLevel(driver, level) {
  const name = LEVELS[level].bevy
  log({ cmd: `/camera_mode ${name}`, out: String(await con(driver, `/camera_mode ${name}`)).slice(0, 300) })
  await waitFor(async () => {
    const s = await json(driver, '/camera_state')
    return s.levelInEffect === name && !s.blending
  }, { timeout: 15_000, what: `the ${name} camera` })
  await sleep(1000)
}

async function preflight(driver, engineSha) {
  const checks = []
  const ask = async (line) => {
    try {
      return { ok: true, out: String(await con(driver, line)) }
    } catch (e) {
      return { ok: false, out: String(e?.message ?? e) }
    }
  }
  const world = await ask('/world_state')
  checks.push({ name: 'in the world', pass: world.ok && JSON.parse(world.out).inWorld === true, detail: world.out.slice(0, 200) })
  let free
  try {
    free = (await releaseKeyboard(driver)).keyboardClaimed === false
  } catch {
    free = false
  }
  checks.push({ name: 'the keyboard is free', pass: free, detail: free ? 'keyboardClaimed false' : 'a text field holds the keyboard' })
  const scene = await ask('/current_scene_state')
  checks.push({ name: 'on the track', pass: scene.ok, detail: scene.out.slice(0, 200) })
  // the movement scene, a portable the page loads, moves the player: the run's speed widens the view
  const scenes = await ask('/live_scenes')
  const movement = scenes.out.split('\n').find((l) => l.startsWith('Movement Controller ['))
  checks.push({ name: 'the movement scene runs', pass: scenes.ok && !!movement && movement.includes(', portable') && !movement.includes(', broken'), detail: scenes.out.slice(0, 300) })
  const recorder = await ask('/movement_trace status')
  checks.push({ name: 'the recorder answers', pass: recorder.ok, detail: recorder.out.slice(0, 200) })
  const camera = await ask('/camera_state')
  checks.push({ name: 'the camera answers', pass: camera.ok, detail: camera.out.slice(0, 300) })
  const perf = await ask('/performance_state')
  const version = perf.ok ? JSON.parse(perf.out).version : perf.out
  checks.push({ name: 'engine build', pass: !engineSha || String(version).includes(engineSha), detail: `version ${version}${engineSha ? `, want ${engineSha}` : ''}` })
  return checks
}

const USAGE = 'usage: node run-suite.mjs --suite look|fov|<dir> --out <run dir> [--levels first,third,drone] [--fps 60] [--repeats 2] [--spawn x,y,z,yaw] [--url <url> | --web-app <dir> [--web-port 0]] [--headless] [--no-vsync] [--engine-sha <sha>] [--only <ids>] [--preflight-only]'
let a
try {
  a = parseArgs(process.argv.slice(2), {
    suite: '', out: '', levels: 'first,third,drone', fps: '60', repeats: '2', spawn: TRACK.spawn, url: DEFAULT_URL,
    webApp: '', webPort: '0', headless: false, noVsync: false, engineSha: '', only: '', preflightOnly: false, base: TRACK.base.join(','),
  })
  if (!a.suite || !a.out) throw new Error('--suite and --out are needed')
  if (a.webApp && a.url !== DEFAULT_URL) throw new Error('--web-app serves the page itself: leave --url out')
} catch (e) {
  console.error(`${e.message}\n${USAGE}`)
  process.exit(2)
}
const scenarios = loadSuite(a.suite, a.only || null)
const levels = levelsOf(a.levels)
const fpsList = a.fps.split(',').map(Number)
const repeats = Number(a.repeats)
const base = a.base === 'any' ? null : a.base.split(',').map(Number)
const out = path.resolve(a.out)
mkdirSync(out, { recursive: true })
log({ suite: a.suite, scenarios: scenarios.map((s) => s.id), levels, fps: fpsList, repeats, out })

let served = null
if (a.webApp) {
  served = await serveWebApp(a.webApp, Number(a.webPort))
  a.url = served.url
  a.engineSha ||= served.revision
}
let driver
try {
  driver = await start({ url: a.url, headless: a.headless, vsync: !a.noVsync })
} catch (e) {
  log({ error: String(e?.stack ?? e) })
  await served?.server.close()
  process.exit(1)
}
let code = 0
try {
  const checks = await preflight(driver, a.engineSha)
  const setup = { url: a.url, webApp: a.webApp ? path.resolve(a.webApp) : null, engineSha: a.engineSha || null, vsync: !a.noVsync, headless: a.headless }
  writeFileSync(path.join(out, 'bevy-preflight.json'), JSON.stringify({ ...setup, checks, at: new Date().toISOString() }, null, 1))
  for (const c of checks) log({ preflight: c.name, pass: c.pass, detail: c.detail })
  if (checks.some((c) => !c.pass)) throw new Error('preflight failed: no runs made')
  if (!a.preflightOnly) {
    let warm = false
    for (const level of levels) {
      await setLevel(driver, level)
      const dir = path.join(out, level, 'bevy')
      mkdirSync(dir, { recursive: true })
      if (!warm) {
        // the first run after loading can meet a late scene: one throwaway run
        const w = await runOnce(driver, scenarios[0], { fps: fpsList[0], repeat: 0, spawn: a.spawn, base })
        log({ warmup: w.status })
        warm = true
      }
      for (const fps of fpsList) {
        for (const scenario of scenarios) {
          for (let r = 1; r <= repeats; r++) {
            let res
            for (let attempt = 1; ; attempt++) {
              try {
                res = await runOnce(driver, scenario, { fps, repeat: r, spawn: a.spawn, base })
                break
              } catch (e) {
                log({ scenario: scenario.id, level, fps, r, attempt, error: String(e.message ?? e) })
                if (attempt >= 3) throw e
              }
            }
            const file = path.join(dir, `${scenario.id}__fps${fps}__r${r}.jsonl`)
            writeFileSync(file, res.text)
            log({ wrote: file, ...res.status })
          }
        }
      }
    }
  }
} catch (e) {
  log({ error: String(e?.stack ?? e) })
  code = 1
} finally {
  await driver.close()
  await served?.server.close()
}
process.exit(code)
