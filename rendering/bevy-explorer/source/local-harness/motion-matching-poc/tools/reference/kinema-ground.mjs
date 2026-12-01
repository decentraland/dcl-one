import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createKinemaGroundMotor, createKinemaIntent, kinemaInputHz as hz } from '../../references/controllers/kinema.ts'
import { groundInputs } from './ground-cases.mjs'
import { measureGround, oracleFailures } from './ground-motion-report.mjs'

const root = resolve(import.meta.dirname, '../../.local')
const suite = join(root, 'ground-parity')
const cases = join(suite, 'cases')
const archive = join(root, 'day-kinema-output/native-horizontal')
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const readTrace = async path => (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const writeJson = (path, data) => writeFile(path, JSON.stringify(data) + '\n')
const radians = Math.PI / 180
const limit = 0.00005
const toInput = ({ right, fwd: forward, yaw: cameraYaw, walk, sprint }) => ({
  right, forward, cameraYaw, walk, sprint,
})

// The archived capture predates camera telemetry. Reconstruct the camera
// using the stock FollowCamera and the observed root from the preceding tick.
function stockCamera() {
  const radius = 6.7 * Math.cos(24 * radians)
  const blend = 1 - Math.exp(-6 / hz)
  let x = 0, z = -6
  let yaw = 0
  return {
    yaw: () => yaw,
    follow: row => {
      x += (row.position.x - x) * blend
      z += (row.position.z - radius - z) * blend
      yaw = Math.atan2(row.position.x - x, row.position.z - z) / radians
    },
  }
}

function measuredYaw({ x, y, z, w }) {
  return Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y)) / radians
}

function intentReport(scenario, trace, archived) {
  const frames = groundInputs(scenario, hz)
  assert.equal(trace.length, frames.length, 'Native capture length differs from tape')
  const stock = archived ? stockCamera() : undefined
  const intent = createKinemaIntent()
  let maxMps = 0, squared = 0
  for (const [i, row] of trace.entries()) {
    const input = toInput(frames[i])
    assert.equal(row.tick, i)
    assert.equal(row.right, input.right)
    assert.equal(row.forward, input.forward)
    if (stock) input.cameraYaw = stock.yaw()
    else {
      const discrepancy = ((input.cameraYaw - row.cameraYaw) % 360 + 540) % 360 - 180
      assert(Math.abs(discrepancy) < 0.0001, 'Native camera did not consume the tape heading')
      assert.equal(row.walk, input.walk)
      assert.equal(row.sprint, input.sprint)
    }
    const velocity = intent.step(input)
    const wanted = archived ? row.requested : row.intent
    const error = Math.hypot(wanted.x - velocity.vx, wanted.z - velocity.vz)
    squared += error * error
    maxMps = Math.max(maxMps, error)
    stock?.follow(row)
  }
  return {
    scope: 'Kinema LocomotionInputProvider desired velocity',
    scenario: scenario.id,
    samples: trace.length,
    maxMps,
    rmsMps: Math.sqrt(squared / trace.length),
    pass: maxMps <= limit,
  }
}

function nativeRoot(scenario, trace) {
  const warmup = Math.round(scenario.settle * hz)
  assert(warmup > 0, 'Root capture requires an idle settle')
  const origin = trace[warmup - 1].position
  let before = origin
  let deltaX = 0, deltaZ = 0, worstRootDeltaError = 0
  const ground = trace.slice(warmup).map((row, i) => {
    const { x, z } = row.position
    const vx = (x - before.x) * hz
    const vz = (z - before.z) * hz
    before = row.position
    deltaX += row.rootDelta.x
    deltaZ += row.rootDelta.z
    worstRootDeltaError = Math.max(worstRootDeltaError, Math.hypot(
      x - origin.x - deltaX, z - origin.z - deltaZ,
    ))
    return { tick: i, t: i / hz, x: x - origin.x, z: z - origin.z, vx, vz, yaw: measuredYaw(row.rotation) }
  })
  return {
    source: 'Unity KinemaTestScene controller on an instrumented flat floor',
    mode: 'kinema',
    scenario: scenario.id,
    native: ground,
    airborneFrames: trace.slice(warmup).filter(row => !row.grounded).length,
    worstRootDeltaError,
  }
}

function motorReport(scenario, trace) {
  const input = groundInputs(scenario, hz)
  const warmup = Math.round(scenario.settle * hz)
  const intent = createKinemaIntent()
  const motor = createKinemaGroundMotor()
  for (const raw of input.slice(0, warmup)) intent.step(toInput(raw))
  let predictedYaw = measuredYaw(trace[warmup - 1].rotation)
  motor.reset(predictedYaw)
  const approximateFacing = []
  const replayed = trace.slice(warmup).map(({ rootDelta, rotation, deltaRotation }, i) => {
    // The sample's root is planar. CharacterMotor post-multiplies the
    // Animator delta, so its native pre-motor heading is recoverable here.
    for (const q of [rotation, deltaRotation])
      assert(Math.abs(q.x) < 0.00001 && Math.abs(q.z) < 0.00001, 'Expected a planar root quaternion')
    const rootYaw = measuredYaw(deltaRotation)
    const nativeFacing = measuredYaw(rotation) - rootYaw
    const body = motor.step(nativeFacing, { x: rootDelta.x, z: rootDelta.z, yaw: rootYaw })

    // Keep an independent angular experiment visible. At exact reversals
    // the ideal heading difference can choose the opposite turn from Unity's
    // float32 quaternion path. It must not be used by the replayed motor.
    const velocity = intent.step(toInput(input[warmup + i]))
    if (Math.hypot(velocity.vx, velocity.vz) >= 0.3) {
      const targetYaw = Math.atan2(velocity.vx, velocity.vz) / radians
      let turn = targetYaw - predictedYaw
      if (turn > 180) turn -= 360
      else if (turn < -180) turn += 360
      const maxStep = 360 / hz
      predictedYaw += Math.max(-maxStep, Math.min(maxStep, turn))
    }
    predictedYaw += rootYaw
    if (predictedYaw > 180) predictedYaw -= 360
    else if (predictedYaw < -180) predictedYaw += 360

    const sample = { tick: i, t: i / hz, ...body }
    approximateFacing.push({ ...sample, yaw: predictedYaw })
    return sample
  })
  const motion = nativeRoot(scenario, trace)
  const metrics = measureGround(motion.native, replayed)
  const failures = oracleFailures(metrics)
  const facingMetrics = measureGround(motion.native, approximateFacing)
  return {
    scope: 'Kinema flat motor replay with native resolved facing and world Animator deltas',
    scenario: scenario.id,
    metrics,
    failures,
    pass: motion.airborneFrames === 0 && failures.length === 0,
    facingExperiment: {
      headingRms: facingMetrics.headingRms,
      headingMax: facingMetrics.headingMax,
      failures: oracleFailures(facingMetrics),
    },
  }
}

async function checkMotor(names) {
  const combined = []
  for (const name of names) {
    assert(/^[\w.-]+$/.test(name), 'Expected a ground scenario id')
    const scenario = await readJson(join(cases, name + '.json'))
    const directory = join(suite, 'kinema-flat', name)
    const trace = await readTrace(join(directory, 'unity.jsonl'))
    const measured = intentReport(scenario, trace, false)
    assert(measured.pass, 'Native intent disagrees with the tape')
    const report = motorReport(scenario, trace)
    await writeJson(join(directory, 'root-motor-report.json'), report)
    console.log(JSON.stringify(report))
    combined.push(report)
  }
  await writeJson(join(suite, 'kinema-flat', 'motor-summary.json'), combined)
  if (combined.some(r => !r.pass)) process.exitCode = 1
}

async function checkArchive() {
  const archived = new Set((await readdir(archive, { withFileTypes: true }))
    .filter(x => x.isDirectory()).map(x => x.name))
  const manifest = await readJson(join(suite, 'manifest.json'))
  const reports = []
  for (const entry of manifest.filter(x => x.source.startsWith('scenarios-anim-h/'))) {
    const archiveId = basename(entry.source).replace(/__fps60\.json$/, '')
    if (!archived.has(archiveId)) continue
    const scenario = await readJson(join(cases, entry.file))
    const trace = await readTrace(join(archive, archiveId, 'trace.jsonl'))
    const report = intentReport(scenario, trace, true)
    reports.push(report)
    console.log(JSON.stringify(report))
  }
  assert.equal(reports.length, 18)
  await writeJson(join(suite, 'kinema-intent-archive.json'), reports)
  if (reports.some(r => !r.pass)) process.exitCode = 1
}

async function captureNative(names) {
  const executable = join(suite, 'kinema-build/KinemaGround.exe')
  const capture = promisify(execFile)
  const combined = []
  for (const name of names) {
    assert(/^[\w.-]+$/.test(name), 'Expected a ground scenario id')
    const scenario = await readJson(join(cases, name + '.json'))
    assert.equal(scenario.id, name)
    const directory = join(suite, 'kinema-flat', name)
    await mkdir(directory, { recursive: true })
    const tape = join(directory, 'tape.json')
    const trace = join(directory, 'unity.jsonl')
    const frameInput = groundInputs(scenario, hz).map(({ right, fwd: forward, yaw, walk, sprint }) => ({
      right, forward, yaw, walk, sprint,
    }))
    await writeJson(tape, { frames: frameInput })
    await capture(executable, ['-batchmode', '-nographics', '-kinemaGroundTape', tape,
      '-kinemaGroundOut', trace, '-logFile', join(directory, 'unity.log')], {
      cwd: join(suite, 'kinema-build'), timeout: 90000, windowsHide: true,
    })
    const measured = await readTrace(trace)
    const intent = intentReport(scenario, measured, false)
    const motion = nativeRoot(scenario, measured)
    await writeJson(join(directory, 'native.json'), motion)
    const report = { ...intent, airborneFrames: motion.airborneFrames, worstRootDeltaError: motion.worstRootDeltaError }
    console.log(JSON.stringify(report))
    combined.push(report)
  }
  await writeJson(join(suite, 'kinema-flat', 'summary.json'), combined)
  if (combined.some(r => !r.pass || r.airborneFrames > 0)) process.exitCode = 1
}

const [mode, ...names] = process.argv.slice(2)
if (!mode || mode === '--archive') await checkArchive()
else {
  assert((mode === '--native' || mode === '--motor') && names.length,
    'Use --archive or --native/--motor <scenario ids|--all>')
  const selected = names.length === 1 && names[0] === '--all'
    ? (await readJson(join(suite, 'manifest.json'))).map(({ id }) => id)
    : names
  if (mode === '--native') await captureNative(selected)
  else await checkMotor(selected)
}
