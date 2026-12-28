#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { attachApp, inspectRenderWorkers, serveApp, startChrome } from './chrome.mjs'
import { canvasReady, isAtCentre, makeObservations } from './observations.mjs'
import { playTape } from './tape.mjs'
import { verifyTapeInput } from './attempts.mjs'
import { playHeld } from './held.mjs'
import { playJumps } from './jump.mjs'

// The tapes that walk through several frame caps and repeat each case.
const REPEATED_TAPES = { held: playHeld, 'tap-jump': playJumps }
const USAGE = 'node web/browser.mjs --app <absolute dist/web> --realm <local URL> --out <new directory> --fps 30 --arm base|fixed [--tape held|tap-jump --attempts <n>] [--chrome <absolute executable>] [--headed]'
const CID = /^baf[a-z2-7]+$/
const CONTROLLER_ABOUT = 'movement-scene/static/MovementScene/about'
const WARMUP_MS = 85000

function argumentsFromCli(signal) {
  const { values } = parseArgs({ options: {
    app: { type: 'string' }, realm: { type: 'string' }, out: { type: 'string' },
    fps: { type: 'string' }, arm: { type: 'string' }, chrome: { type: 'string' },
    tape: { type: 'string', default: 'smoke' }, attempts: { type: 'string', default: '12' },
    headed: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return null
  if (!values.app || !isAbsolute(values.app) || !values.realm || !values.out ||
      !['smoke', ...Object.keys(REPEATED_TAPES)].includes(values.tape) || !/^[1-9]\d?$/.test(values.attempts) ||
      !(values.tape !== 'smoke' ? /^\d{1,3}(,\d{1,3})*$/ : /^(30|60)$/).test(values.fps) || !['base', 'fixed'].includes(values.arm)) throw Error(USAGE)
  const realm = new URL(values.realm)
  if (!['http:', 'https:'].includes(realm.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(realm.hostname) ||
      realm.username || realm.password || realm.search || realm.hash ||
      !/^\/(quiet|pressure-[1-9]\d*)\/?$/.test(realm.pathname)) {
    throw Error('--realm must be a loopback /quiet or /pressure-<N> URL')
  }
  realm.pathname = realm.pathname.replace(/\/$/, '')
  const fpsList = values.fps.split(',').map(Number)
  if (fpsList.includes(0)) throw Error(USAGE)
  return { ...values, realm, out: resolve(values.out), fps: fpsList[0], fpsList, attempts: Number(values.attempts), signal }
}

function entityCid(about, name) {
  const urns = about?.configurations?.scenesUrn
  const match = Array.isArray(urns) && urns.length === 1 &&
    /^urn:decentraland:entity:(baf[a-z2-7]+)(?:\?|$)/.exec(urns[0])
  if (!match) throw Error(`${name} must announce one entity CID`)
  return match[1]
}

const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function inspectBundle(app) {
  const about = await readJson(join(app, CONTROLLER_ABOUT))
  const controllerCid = entityCid(about, 'Bundled Movement Controller')
  const entityFile = `movement-scene/static/${controllerCid}`
  const entity = await readJson(join(app, entityFile))
  const game = entity.content?.filter(row => row.file === 'bin/game.js')
  if (!game || game.length !== 1 || !CID.test(game[0].hash)) throw Error('Invalid Movement Controller entity')
  const gameCid = game[0].hash
  const gameFile = `movement-scene/static/${gameCid}`
  const required = ['index.html', 'app.html', 'engine/pkg/webgpu_build_bg.wasm',
    'engine/pkg-scene/dcl_scene_wasm_bg.wasm', 'engine/pkg/sandbox_worker.bundle.js',
    CONTROLLER_ABOUT, entityFile, gameFile]
  const manifest = await readJson(join(app, 'sites-play.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  const hashes = {}
  for (const path of required) {
    const digest = await sha256(join(app, path))
    const declared = manifest?.files?.[path]
    if (declared !== undefined && declared !== digest) throw Error(`Package manifest does not match ${path}`)
    hashes[path] = { sha256: digest, declared: declared !== undefined }
  }
  await access(join(app, 'bridge-scene/static/BevyExplorerUI/about'))
  return { label: basename(app), controllerCid, gameCid, gameSha256: hashes[gameFile].sha256,
    indexedManifest: !!manifest?.files, buildRevision: manifest?.build_revision ?? null, engine: manifest?.engine ?? null, hashes }
}

async function requireScenes(probe, track, controller) {
  const reply = await probe.command('/live_scenes')
  if (typeof reply !== 'string') throw Error('/live_scenes returned an unsupported reply')
  const scenes = reply.split(/\r?\n/).map(line => line.trim())
  if (!scenes.includes(`Locomotion Track [${track}]`) ||
      !scenes.includes(`Movement Controller [${controller}, portable]`)) {
    throw Error('The active scene list does not contain the expected track and bundled controller')
  }
  return scenes
}

async function waitForWorld(probe, realm, track, controller, panics) {
  const until = performance.now() + 150000
  let issue = 'no reply'
  while (performance.now() < until) {
    if (panics.length) throw Error(`The engine panicked during startup: ${panics.join(' | ')}`)
    try {
      const world = await probe.readyWorld(realm.origin)
      const scenes = await requireScenes(probe, track, controller)
      return { world, scenes }
    } catch (error) { issue = error.message }
    await probe.wait(350)
  }
  throw Error(`Local track did not become ready: ${issue}`)
}

async function centrePlayer(probe, realm) {
  await probe.command('/teleport 24 44 --spawn track-centre')
  const until = performance.now() + 22000
  while (performance.now() < until) {
    try {
      const state = await probe.readyWorld(realm.origin)
      if (isAtCentre(state.value.position)) return state
    } catch { /* The teleport can enter an ordinary world transition. */ }
    await probe.wait(250)
  }
  throw Error('The local player did not reach track-centre')
}

function frameWindow(report, fps, after) {
  return report.targetFps === fps && report.sampling?.status === 'sampling' &&
    report.snapshot?.takenAtRealSeconds > after && report.snapshot?.durationSeconds >= 14 &&
    Number.isInteger(report.cpuFrameTimes?.sampleCount) && report.cpuFrameTimes.sampleCount > 0 &&
    ['p50Ms', 'p95Ms', 'maxMs'].every(key => Number.isFinite(report.cpuFrameTimes[key]))
}

async function sampleFrameWindows(probe, fps, record) {
  const initial = await probe.command('/performance_state')
  record.initial = initial
  if (initial.targetFps !== fps) throw Error('Engine did not enter the requested frame cap')
  // The first new buffer may have started before the track, focus or cap was confirmed.
  // The next completed buffer is the first usable pre-tape window.
  const until = performance.now() + WARMUP_MS
  let previous = initial.snapshot?.takenAtRealSeconds ?? -1
  for (let i = 0; i < 2; i++) {
    let found = false
    while (performance.now() < until) {
      await probe.requireFocus()
      const sample = await probe.command('/performance_state')
      if (frameWindow(sample, fps, previous)) {
        previous = sample.snapshot.takenAtRealSeconds
        if (i === 0) record.discarded = sample
        else record.measured = sample
        found = true
        break
      }
      await probe.wait(500)
    }
    if (!found) throw Error('No completed engine frame buffer while centred, focused and capped')
  }
  const report = record.measured
  return { source: 'engine /performance_state cpuFrameTimes', window: 'pre-tape-center',
    seconds: report.snapshot.durationSeconds, n: report.cpuFrameTimes.sampleCount,
    p50: report.cpuFrameTimes.p50Ms, p95: report.cpuFrameTimes.p95Ms, max: report.cpuFrameTimes.maxMs }
}

async function snapshot(cdp, out, file, evidence) {
  try {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, undefined, 9000)
    await writeFile(join(out, file), Buffer.from(data, 'base64'), { flag: 'wx' })
    evidence.screenshots.push(file)
  } catch (error) { evidence.screenshotErrors.push({ file, message: error.message }) }
}

function verifyInput(evidence) {
  const { page, sends } = evidence
  if (!page || page.dom.length !== sends.length || !sends.length) {
    throw Error('CDP sends and actual DOM input counts do not match')
  }
  const matching = page.dom.every((event, i) => event.trusted === true && event.repeat === false &&
    event.focused && event.visible && event.target === 'mygame-canvas' &&
    event.code === sends[i].code && event.type === sends[i].type && Number.isFinite(event.domMs) &&
    (i === 0 || event.domMs >= page.dom[i - 1].domMs) &&
    Number.isFinite(sends[i].ackNodeMs) && sends[i].ackNodeMs >= sends[i].sentNodeMs)
  if (!matching) throw Error('The trusted CDP event tape diverged, repeated or left the owned canvas')
  const active = page.focusChanges.filter(event => event.ms >= page.dom[0].domMs && event.ms <= page.dom.at(-1).domMs)
  if (active.some(row => !row.documentFocused || !row.visible || !row.canvasFocused)) {
    throw Error('The input tape included a canvas focus or visibility loss')
  }
}

const verdict = checks => checks.some(row => row.status === 'fail') ? 'fail'
  : checks.some(row => row.status === 'inconclusive') ? 'inconclusive' : 'pass'

async function main() {
  const abort = new AbortController()
  const stop = () => abort.abort(Error('Interrupted by operator'))
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const options = argumentsFromCli(abort.signal)
  if (!options) { console.log(USAGE); return }
  await mkdir(options.out)
  const evidence = { sends: [], trials: [], page: null, remap: null, trustedTape: false }
  const setup = { screenshots: [], screenshotErrors: [], frameWindows: {} }
  const report = {
    schemaVersion: 1, platform: 'web', arm: options.arm, transport: 'cdp', status: 'error',
    checks: [], metrics: { frameTimeMs: null, shortJump: null, releaseRepress: null },
    environment: { targetFps: options.tape !== 'smoke' ? options.fpsList : options.fps, tape: options.tape, engineVersion: null, sceneCid: null, controllerCid: null,
      adapter: null, viewport: null, headed: options.headed, realmProfile: options.realm.pathname.slice(1) },
    errors: [], evidence: { input: 'input-evidence.json', environment: 'environment-evidence.json', browserLog: 'chrome.log' },
  }
  let stage = 'bundle'
  let server, chrome, app, probe
  try {
    const bundle = setup.bundle = await inspectBundle(options.app)
    report.environment.controllerCid = bundle.controllerCid
    stage = 'realm'
    const response = await fetch(options.realm.href + '/about', { redirect: 'error',
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(6000)]) })
    if (!response.ok) throw Error(`Realm /about returned HTTP ${response.status}`)
    const track = report.environment.sceneCid = entityCid(await response.json(), 'Locomotion realm')
    stage = 'chrome'
    server = await serveApp(options.app)
    const address = new URL('/', server.origin)
    address.search = new URLSearchParams({ baseDomain: 'decentraland.zone', position: '24,44', guest: '1', realm: options.realm.href })
    chrome = await startChrome(options, address.href)
    setup.chromeFlags = chrome.flags
    app = await attachApp(await chrome.ready(), server.origin, options.signal)
    setup.chromeVersion = await app.cdp.send('Browser.getVersion')
    report.environment.chromeVersion = setup.chromeVersion.product
    probe = makeObservations(app, options.signal, evidence)
    stage = 'world'
    setup.ready = await waitForWorld(probe, options.realm, track, bundle.controllerCid, app.panics)
    setup.centre = await centrePlayer(probe, options.realm)
    const selected = setup.selected = await probe.command(`/set_scene ${bundle.controllerCid}`)
    if (typeof selected !== 'string' || !selected.includes("active scene set to 'Movement Controller'")) {
      throw Error('Inspector did not select the bundled Movement Controller')
    }
    const cap = setup.fpsReply = await probe.command(`/session_graphics fps ${options.fps}`)
    if (typeof cap !== 'string' || !cap.includes(`fps set to ${options.fps}`)) {
      throw Error('Engine did not acknowledge the session FPS override')
    }
    await probe.startCapture()
    report.environment.viewport = await probe.focus()
    const viewport = report.environment.viewport
    if (!canvasReady(viewport) || viewport.inner[0] !== 1600 || viewport.inner[1] !== 900 || viewport.dpr !== 1) {
      throw Error('The isolated canvas did not enter the 1600 × 900 viewport at DPR 1')
    }
    stage = 'gpu'
    const workerEvidence = setup.renderWorkers = await inspectRenderWorkers(app, server.origin)
    const devices = workerEvidence.flatMap(row => row.devices ?? [])
    const distinct = new Map(devices.map(device => [JSON.stringify(device), device]))
    if (distinct.size !== 1) throw Error('Expected one identifiable configured WebGPU render-worker device')
    const [adapter] = distinct.values()
    report.environment.adapter = adapter
    if (adapter.isFallbackAdapter !== false || !adapter.isolated ||
        (!adapter.vendor && !adapter.architecture && !adapter.device) ||
        /swiftshader|llvmpipe|software raster|microsoft basic/i.test(JSON.stringify(adapter))) {
      throw Error('The configured render-worker WebGPU device is not verified hardware')
    }
    await snapshot(app.cdp, options.out, 'before.png', setup)
    if (options.tape !== 'smoke') {
      stage = 'input'
      setup.engine = await probe.command('/performance_state')
      report.environment.engineVersion = setup.engine.version ?? null
      await REPEATED_TAPES[options.tape](probe, { ...options, realmOrigin: options.realm.origin }, evidence, report.checks, report.metrics)
      evidence.page = await probe.readCapture()
      verifyTapeInput(evidence)
      evidence.trustedTape = true
      stage = 'postflight'
      setup.finalWorld = await probe.readyWorld(options.realm.origin)
      setup.finalScenes = await requireScenes(probe, track, bundle.controllerCid)
      if (app.panics.length) throw Error(`The engine panicked: ${app.panics.join(' | ')}`)
      await snapshot(app.cdp, options.out, 'after.png', setup)
    } else {
      stage = 'frames'
      report.metrics.frameTimeMs = await sampleFrameWindows(probe, options.fps, setup.frameWindows)
      report.environment.engineVersion = setup.frameWindows.measured.version ?? null
      setup.measuredWorld = await probe.readyWorld(options.realm.origin)
      if (!isAtCentre(setup.measuredWorld.value.position)) throw Error('Player left track-centre during the frame window')
      await requireScenes(probe, track, bundle.controllerCid)
      stage = 'input'
      await playTape(probe, { fps: options.fps, realmOrigin: options.realm.origin }, evidence, report.checks, report.metrics)
      evidence.page = await probe.readCapture()
      verifyInput(evidence)
      evidence.trustedTape = true
      report.metrics.inputTape = { sent: evidence.sends.length, matchedTrusted: evidence.page.dom.length }
      stage = 'postflight'
      await probe.requireFocus()
      setup.finalWorld = await probe.readyWorld(options.realm.origin)
      setup.finalScenes = await requireScenes(probe, track, bundle.controllerCid)
      setup.finalPerformance = await probe.command('/performance_state')
      if (setup.finalPerformance.targetFps !== options.fps || setup.finalPerformance.sampling?.status !== 'sampling') {
        throw Error('The session FPS cap or engine sampling state changed')
      }
      setup.finalViewport = await probe.focus()
      if (JSON.stringify(setup.finalViewport) !== JSON.stringify(viewport)) throw Error('The game viewport or focus changed')
      await snapshot(app.cdp, options.out, 'after.png', setup)
    }
    report.status = verdict(report.checks)
  } catch (error) {
    report.errors.push({ stage, message: error.message })
  } finally {
    if (probe && !evidence.page) evidence.page = await probe.readCapture().catch(() => null)
    await probe?.releaseAll()
    app?.cdp.close()
    try { setup.chromeShutdown = await chrome?.close() } catch (error) { report.errors.push({ stage: 'chrome-shutdown', message: error.message }) }
    await server?.close()
    if (report.errors.length) report.status = 'error'
    report.evidence.screenshots = setup.screenshots
    for (const [file, value] of [[report.evidence.input, evidence], [report.evidence.environment, setup], ['report.json', report]]) {
      await writeFile(join(options.out, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
    }
  }
  console.log(`Web ${options.arm}: ${report.status} (${join(options.out, 'report.json')})`)
  if (report.errors.length) for (const { stage, message } of report.errors) console.error(`${stage}: ${message}`)
  process.exitCode = { pass: 0, error: 1, fail: 2, inconclusive: 3 }[report.status]
}

try { await main() } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
