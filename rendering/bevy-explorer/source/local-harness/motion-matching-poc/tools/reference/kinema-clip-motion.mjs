import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createKinemaMatcher } from '../../references/controllers/kinema/matcher.ts'
import { createKinemaQueryPose } from '../../references/controllers/kinema/query-pose.ts'
import { createKinemaRootCurve, rotateKinemaDelta } from '../../references/controllers/kinema/root-curve.ts'
import { kinemaInputHz as hz, kinemaLocomotionAsset, kinemaPort } from '../../references/controllers/kinema.ts'
import { groundInputs } from './ground-cases.mjs'
import { measureGround, oracleFailures } from './ground-motion-report.mjs'

const parity = resolve(import.meta.dirname, '../../.local/ground-parity')
const raw = join(parity, 'kinema-flat')
const build = join(parity, 'kinema-build')
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const readTrace = async path => (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const writeJson = (path, data) => writeFile(path, JSON.stringify(data) + '\n')
const wrap = a => ((a + 540) % 360) - 180
const yaw = q => wrap(Math.atan2(q.y, q.w) * 360 / Math.PI)

function isCut(previous, row, clips) {
  const phaseSpan = row.phase - previous.phase + (row.phase < previous.phase ? clips[row.clip].length : 0)
  return row.clip !== previous.clip || Math.abs(phaseSpan - row.strideWarp / hz) > 0.001
}

function rootCurveComparison(trace, source, curves) {
  const motion = { steps: 0, wraps: 0, cuts: 0, maxStepM: 0, maxStepDegrees: 0 }
  for (let i = 1; i < trace.length; i++) {
    const previous = trace[i - 1]
    const row = trace[i]
    const cut = isCut(previous, row, source.clips)
    if (cut) motion.cuts++
    else if (row.phase < previous.phase) motion.wraps++
    const nativeDeltaYaw = yaw(row.deltaRotation)
    const facing = yaw(row.rotation) - nativeDeltaYaw
    const delta = cut ? { x: 0, z: 0, yaw: 0 } : rotateKinemaDelta(curves[row.clip].between(previous.phase, row.phase), facing)
    motion.steps++
    motion.maxStepM = Math.max(motion.maxStepM, Math.hypot(delta.x - row.rootDelta.x, delta.z - row.rootDelta.z))
    motion.maxStepDegrees = Math.max(motion.maxStepDegrees, Math.abs(wrap(delta.yaw - nativeDeltaYaw)))
  }
  return motion
}

function poseComparison(trace, telemetry, source, poseSource) {
  const pose = createKinemaQueryPose(poseSource)
  const dimensions = poseSource.queryIndices.length * 3
  const query = new Float32Array(dimensions * 2)
  let maxPosition = 0, maxVelocity = 0, firstError, maxLocalPosition = 0
  const maxLocalRotation = pose.joints.map(() => ({ degrees: 0, tick: 0, sinceCut: 0 }))
  let previousCut = -Infinity
  for (const [i, row] of trace.entries()) {
    const native = telemetry[i]
    const cut = i > 0 && isCut(trace[i - 1], row, source.clips)
    if (cut) previousCut = i
    const angle = yaw(row.rotation)
    const { x, y, z } = row.position
    pose.sample(row.clip, row.phase, cut, native.dt, x, z, angle)
    pose.writeQuery(query, 0, x, z, angle)
    for (const [j, joint] of pose.joints.entries()) {
      if (!native.localPositions) break
      const { x, y, z } = native.localPositions[j]
      const p = joint.localPosition
      maxLocalPosition = Math.max(maxLocalPosition, Math.hypot(p.x - x, p.y - y, p.z - z))
      const q = joint.localRotation
      const v = native.localRotations[j]
      const sign = q.x * v.x + q.y * v.y + q.z * v.z + q.w * v.w < 0 ? -1 : 1
      const difference = Math.hypot(q.x - sign * v.x, q.y - sign * v.y, q.z - sign * v.z, q.w - sign * v.w)
      const degrees = 4 * Math.asin(Math.min(1, difference / 2)) * (180 / Math.PI)
      if (degrees > maxLocalRotation[j].degrees) maxLocalRotation[j] = { degrees, tick: i, sinceCut: i - previousCut }
    }
    const cos = Math.cos(angle * Math.PI / 180)
    const sin = Math.sin(angle * Math.PI / 180)
    for (const [j, point] of native.positions.entries()) {
      const velocity = native.velocities[j]
      const px = point.x - x
      const pz = point.z - z
      const p = j * 3
      const v = dimensions + p
      const positionError = Math.hypot(
        query[p] - (cos * px - sin * pz), query[p + 1] - (point.y - y),
        query[p + 2] - (sin * px + cos * pz),
      )
      const velocityError = Math.hypot(
        query[v] - (cos * velocity.x - sin * velocity.z), query[v + 1] - velocity.y,
        query[v + 2] - (sin * velocity.x + cos * velocity.z),
      )
      maxPosition = Math.max(maxPosition, positionError)
      maxVelocity = Math.max(maxVelocity, velocityError)
      if (positionError > 0.001 || velocityError > 0.01) {
        firstError ??= { tick: i, point: source.queryBones[j], positionError, velocityError, cut,
          expected: { x: cos * px - sin * pz, y: point.y - y, z: sin * px + cos * pz },
          sampled: [...query.slice(p, p + 3)] }
      }
    }
  }
  return { maxPosition, maxVelocity, firstError, maxLocalPosition, maxLocalRotation }
}

async function captureQuery(name, directory) {
  await mkdir(directory, { recursive: true })
  await promisify(execFile)(join(build, 'KinemaGround.exe'), [
    '-batchmode', '-nographics', '-kinemaGroundTape', join(raw, name, 'tape.json'),
    '-kinemaGroundOut', join(directory, 'unity.jsonl'), '-kinemaGroundQueryOut', join(directory, 'query.jsonl'),
    '-logFile', join(directory, 'unity.log'),
  ], { cwd: build, timeout: 90000, windowsHide: true })
}

function normalized(tape, trace, compared, heading = row => yaw(row.rotation)) {
  const start = Math.round(tape.settle * hz)
  const origin = trace[start - 1].position
  let prior = origin
  return trace.slice(start).map((row, i) => {
    const { x, z } = row.position
    const motion = {
      tick: i, t: i / hz,
      x: x - origin.x, z: z - origin.z,
      vx: compared ? row.vx : (x - prior.x) * hz,
      vz: compared ? row.vz : (z - prior.z) * hz,
      yaw: heading(row),
    }
    prior = row.position
    return motion
  })
}

function compareMatcher(tape, inputs, trace, matcher, queryTrace) {
  const syntheticTrace = []
  let firstClip, firstPhase, firstSearch, firstPosition, largestQuery
  let searches = 0
  let checkedQueries = 0
  for (const [i, input] of inputs.entries()) {
    const telemetry = queryTrace?.[i]
    const previousSearches = searches
    const native = trace[i]
    const state = matcher.step({
      right: input.right, forward: input.fwd, cameraYaw: input.yaw,
      walk: input.walk, sprint: input.sprint,
    }, telemetry?.dt, telemetry?.time)
    const { clip, phase, stride, facing, selectedFrame, continuedFrame,
      searches: currentSearches, totalCost, continuationCost, targetRotation, jumped } = matcher.debug
    searches = currentSearches
    const details = {
      tick: i, time: i / hz, input,
      native: { clip: native.clip, phase: native.phase, stride: native.strideWarp,
        facing: wrap(yaw(native.rotation) - yaw(native.deltaRotation)),
        selectedFrame: telemetry?.selectedFrame, searches: telemetry?.searches,
        continuedFrame: telemetry?.continuedFrame, totalCost: telemetry?.totalCost,
        continuationCost: telemetry?.continuationCost, targetRotation: telemetry?.targetRotation },
      synthetic: { clip, phase, stride, facing, selectedFrame, continuedFrame,
        searches, totalCost, continuationCost, targetRotation: { ...targetRotation }, jumped },
    }
    if (clip !== native.clip) firstClip ??= details
    if (clip === native.clip && Math.abs(phase - native.phase) > 0.001) firstPhase ??= details
    if (Math.hypot(state.x - native.position.x, state.z - native.position.z) > 0.005) firstPosition ??= details
    if (telemetry) {
      if (searches !== telemetry.searches || (searches > previousSearches && selectedFrame !== telemetry.selectedFrame)) {
        if (!firstSearch) {
          firstSearch = details
          if (searches === telemetry.searches) {
            firstSearch.dimensions = telemetry.query.map((v, j) => ({
              index: j, native: v, synthetic: matcher.debug.query[j], diff: Math.abs(v - matcher.debug.query[j]),
            })).sort((a, b) => b.diff - a.diff).slice(0, 5)
          }
        }
      }
      if (searches > previousSearches && searches === telemetry.searches) {
        checkedQueries++
        const differences = telemetry.query.map((v, j) => Math.abs(v - matcher.debug.query[j]))
        const max = Math.max(...differences)
        if (!largestQuery || max > largestQuery.difference) {
          largestQuery = { tick: i, difference: max, dimension: differences.indexOf(max) }
        }
      }
    }
    syntheticTrace.push({ position: { x: state.x, z: state.z }, vx: state.vx, vz: state.vz, yaw: state.yaw })
  }
  return { synthetic: normalized(tape, syntheticTrace, true, row => row.yaw), firstClip, firstPhase,
    firstSearch, firstPosition, checkedQueries, largestQuery }
}

const args = process.argv.slice(2)
const outputFlag = args.indexOf('--output')
const outputOverride = outputFlag < 0 ? undefined : args.splice(outputFlag, 2)[1]
assert(outputFlag < 0 || /^kinema-[\w.-]+$/.test(outputOverride ?? ''), 'Use a kinema- directory name for --output')
const onlyRoot = args.includes('--root')
const useBakedPose = args.includes('--baked-pose')
const useNativeClock = args.includes('--native-clock')
const capture = args.includes('--capture')
const packed = args.includes('--packed') ? new Uint8Array(await readFile(join(build, kinemaLocomotionAsset))) : undefined
const source = await readJson(join(build, 'matcher-source.json'))
const poseSource = onlyRoot || useBakedPose ? undefined : await readJson(join(build, 'query-pose-source.json'))
const curves = source.clips.map(createKinemaRootCurve)
const outputName = outputOverride ?? (onlyRoot ? 'kinema-root-curves'
  : useBakedPose ? 'kinema-baked-feedback' : packed ? 'kinema-packed-feedback' : 'kinema-live-feedback')
const output = join(parity, useNativeClock ? outputName + '-native-clock' : outputName)
await mkdir(output, { recursive: true })
const names = args.includes('--all')
  ? (await readdir(raw, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
  : args.filter(arg => !arg.startsWith('--'))
assert(names.length, 'Pass --all or one or more flat scenario names')
const results = []
for (const name of names) {
  assert(/^[\w.-]+$/.test(name), 'Expected a ground scenario id')
  const unity = useNativeClock ? join(parity, 'kinema-query-native', name) : join(raw, name)
  if (capture) {
    assert(useNativeClock, 'The read-only query capture uses --native-clock')
    await captureQuery(name, unity)
  }
  const trace = await readTrace(join(unity, 'unity.jsonl'))
  const scenario = await readJson(join(parity, 'cases', name + '.json'))
  const inputs = groundInputs(scenario, hz)
  assert.equal(inputs.length, trace.length)
  const root = rootCurveComparison(trace, source, curves)
  if (onlyRoot) {
    const pass = root.maxStepM <= 0.00001 && root.maxStepDegrees <= 0.001
    results.push({ name, root, pass })
    continue
  }
  const queryTrace = useNativeClock ? await readTrace(join(unity, 'query.jsonl')) : undefined
  const matcher = packed
    ? await kinemaPort.create(async name => {
      assert.equal(name, kinemaLocomotionAsset)
      return packed
    })
    : createKinemaMatcher(source, poseSource && createKinemaQueryPose(poseSource))
  const native = normalized(scenario, trace, false)
  const { synthetic, ...diagnostics } = compareMatcher(scenario, inputs, trace, matcher, queryTrace)
  const metrics = measureGround(native, synthetic)
  const failures = oracleFailures(metrics)
  const pose = queryTrace && poseSource ? poseComparison(trace, queryTrace, source, poseSource) : undefined
  results.push({ name, root, metrics, failures, pose, ...diagnostics, pass: failures.length === 0 })
  await writeJson(join(output, name + '.json'), {
    mode: 'kinema', scenario: name, firstSampleAfterStep: true, native, synthetic,
  })
}
const totals = results.reduce((summary, row) => {
  summary.steps += row.root.steps
  summary.wraps += row.root.wraps
  summary.cuts += row.root.cuts
  summary.maxStepM = Math.max(summary.maxStepM, row.root.maxStepM)
  summary.maxStepDegrees = Math.max(summary.maxStepDegrees, row.root.maxStepDegrees)
  summary.worstPositionM = Math.max(summary.worstPositionM, row.metrics?.positionMax ?? 0)
  summary.passed += Number(row.pass)
  return summary
}, { steps: 0, wraps: 0, cuts: 0, maxStepM: 0, maxStepDegrees: 0, worstPositionM: 0, passed: 0 })
await writeJson(join(output, 'summary.json'), { onlyRoot, useBakedPose, useNativeClock, packed: !!packed, totals, results })
console.log(`${outputName}: ${totals.passed}/${names.length}`, totals)
if (totals.passed !== names.length) process.exitCode = 1
