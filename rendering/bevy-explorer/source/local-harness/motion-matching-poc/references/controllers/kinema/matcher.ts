import type { GroundInput } from '../contract.ts'
import { createKinemaGroundMotor, createKinemaIntent, kinemaInputHz } from './root-motor.ts'
import { createKinemaHeading } from './heading.ts'
import { createKinemaRootCurve, rotateKinemaDelta, type KinemaClip } from './root-curve.ts'

interface DatabaseFrame {
  ClipIndex: number
  Time: number
  IsMirrored: boolean
}

export interface KinemaMatcherSource {
  dimension: number
  features: number[]
  mean: number[]
  std: number[]
  trajectoryTimes: number[]
  footPhases: number[]
  queryBones: string[]
  frames: DatabaseFrame[]
  clips: KinemaClip[]
}

export interface KinemaQueryPose {
  reset(): void
  writeQuery(query: Float32Array, positionOffset: number, x: number, z: number, facing: number): void
  sample(clip: number, phase: number, jumped: boolean, dt: number, x: number, z: number, yaw: number): void
}

const f = Math.fround
const stepTime = f(1 / kinemaInputHz)
// The stock fixed-rate Unity player initializes the first update with its
// project fixed step, before captureFramerate owns subsequent update steps.
const startupTime = f(0.02)
const searchInterval = f(0.1)
const radians = Math.PI / 180
const wrap = (yaw: number) => (((yaw % 360) + 540) % 360) - 180

function frameAt(frames: readonly DatabaseFrame[], clip: Readonly<KinemaClip>, phase: number) {
  let low = clip.startFrame
  let high = low + clip.frameCount - 1
  while (low < high) {
    const middle = (low + high + 1) >>> 1
    if (frames[middle].Time <= phase) low = middle
    else high = middle - 1
  }
  const next = low + 1
  return next < clip.startFrame + clip.frameCount
    && f(frames[next].Time - phase) < f(phase - frames[low].Time) ? next : low
}

function localClock(clock: number, clip: Readonly<KinemaClip>) {
  const time = f(clock)
  return clip.loop ? f(time - f(Math.floor(f(time / clip.length)) * clip.length)) : Math.min(time, clip.length)
}

function predictPosition(t: number) {
  const w = 2 / 0.35
  return (2 - Math.exp(-w * t) * (2 + w * t)) / w
}

function predictFacing(t: number) {
  const w = 2 / 0.25
  return 1 - Math.exp(-w * t) * (1 + w * t)
}

export function createKinemaMatcher(source: Readonly<KinemaMatcherSource>, pose?: KinemaQueryPose) {
  const { dimension, mean, std, features, trajectoryTimes, queryBones, frames, clips, footPhases } = source
  const poseOffset = trajectoryTimes.length * 4
  const velocityOffset = poseOffset + queryBones.length * 3
  const rootOffset = velocityOffset + queryBones.length * 3
  if (dimension !== rootOffset + 2 || frames.some(frame => frame.IsMirrored)
    || clips.some(clip => !clip.loop)) {
    throw new Error('Expected the stock Kinema locomotion database with planar looping clips')
  }
  const curves = clips.map(createKinemaRootCurve)
  const rootSpeed = frames.map((_, i) => {
    const offset = i * dimension + rootOffset
    return Math.hypot(
      f(f(features[offset] * std[rootOffset]) + mean[rootOffset]),
      f(f(features[offset + 1] * std[rootOffset + 1]) + mean[rootOffset + 1]),
    )
  })
  const weights = Float32Array.from({ length: dimension }, (_, i) =>
    i < trajectoryTimes.length * 2 ? 1.6 : i < poseOffset ? 1.3 : i < velocityOffset ? 1 : i < rootOffset ? 0.6 : 0.8)
  const prediction = trajectoryTimes.map(time => ({
    time,
    positionBlend: predictPosition(time),
    facingBlend: predictFacing(time),
  }))

  const intent = createKinemaIntent()
  const heading = createKinemaHeading()
  const motor = createKinemaGroundMotor()
  const zeroDelta = { x: 0, z: 0, yaw: 0 }
  const query = new Float32Array(dimension)
  const historySize = 128
  const history = Array.from({ length: historySize }, () => ({ time: 0, x: 0, z: 0, yaw: 0 }))
  const trajectory = prediction.map(() => ({ x: 0, z: 0, yaw: 0, searchedX: 0, searchedZ: 0 }))
  const debug = {
    tick: 0, clip: 0, phase: 0, stride: 1, facing: 0, searches: 0, selectedFrame: 0,
    continuedFrame: 0, totalCost: 0, continuationCost: 0, jumped: false, query,
    targetRotation: heading.target, rotation: heading.body,
  }
  let clock = 0
  let elapsedTime = 0
  let searchTimer = 0
  let sinceSearch = 0
  let historyCount = 0
  let state = motor.reset(0)

  function reset() {
    // The sample spawns facing +Z independently of the camera orbit.
    state = motor.reset(0)
    intent.reset()
    heading.reset()
    pose?.reset()
    clock = elapsedTime = searchTimer = sinceSearch = historyCount = 0
    debug.tick = debug.clip = debug.phase = debug.facing = debug.searches = 0
    debug.selectedFrame = debug.continuedFrame = debug.totalCost = debug.continuationCost = 0
    debug.stride = 1
    debug.jumped = false
    for (const point of trajectory) point.searchedX = point.searchedZ = 0
    return state
  }

  function findBest(currentFrame: number) {
    const phase = footPhases[currentFrame]
    let bestFrame = 0
    let best = Infinity
    for (let frame = 0; frame < frames.length; frame++) {
      const cost = evaluate(frame, phase, best)
      if (cost < best) {
        bestFrame = frame
        best = cost
      }
    }
    debug.selectedFrame = bestFrame
    debug.continuedFrame = currentFrame
    debug.totalCost = best
    debug.continuationCost = evaluate(currentFrame, phase, Infinity)
    return frames[bestFrame]
  }

  function evaluate(frame: number, phase: number, limit: number) {
    const offset = frame * dimension
    const difference = Math.abs(phase - footPhases[frame])
    const phaseDistance = phase >= 0 && footPhases[frame] >= 0 ? Math.min(difference, 1 - difference) : 0
    let cost = 0.5 * phaseDistance * phaseDistance
    for (let i = 0; i < dimension && cost < limit; i++) {
      const d = query[i] - features[offset + i]
      cost += weights[i] * d * d
    }
    return cost
  }

  function writePast(index: number, time: number) {
    let newer = history[(historyCount - 1) % historySize]
    let x = newer.x
    let z = newer.z
    let yaw = newer.yaw
    for (let j = 2; j <= Math.min(historyCount, historySize); j++) {
      const older = history[(historyCount - j) % historySize]
      x = older.x
      z = older.z
      yaw = older.yaw
      if (older.time <= time) {
        const dt = newer.time - older.time
        const portion = dt > 1e-6 ? Math.min(1, Math.max(0, (time - older.time) / dt)) : 0
        x += (newer.x - older.x) * portion
        z += (newer.z - older.z) * portion
        yaw += wrap(newer.yaw - older.yaw) * portion
        break
      }
      newer = older
    }
    trajectory[index].x = x - state.x
    trajectory[index].z = z - state.z
    trajectory[index].yaw = wrap(yaw - debug.facing)
  }

  function writeTrajectory(desiredX: number, desiredZ: number, targetYaw: number) {
    const theta = debug.facing * radians
    const cos = Math.cos(theta)
    const sin = Math.sin(theta)
    let deviation = 0
    let futureCount = 0
    for (let i = 0; i < trajectory.length; i++) {
      const settings = prediction[i]
      const point = trajectory[i]
      if (settings.time < 0) {
        writePast(i, f(elapsedTime + settings.time))
      } else {
        point.x = desiredX * settings.time + (state.vx - desiredX) * settings.positionBlend
        point.z = desiredZ * settings.time + (state.vz - desiredZ) * settings.positionBlend
        point.yaw = wrap(targetYaw - debug.facing) * settings.facingBlend
      }
      const x = point.x
      point.x = cos * x - sin * point.z
      point.z = sin * x + cos * point.z
      if (settings.time > 0) {
        deviation += Math.hypot(point.x - point.searchedX, point.z - point.searchedZ)
        futureCount++
      }
    }
    return deviation / futureCount
  }

  function writeQuery(currentFrame: number) {
    function normalize(index: number, raw: number) {
      query[index] = f(raw - mean[index]) / std[index]
    }
    for (let i = 0; i < trajectory.length; i++) {
      const point = trajectory[i]
      const dir = trajectory.length * 2 + i * 2
      normalize(i * 2, point.x)
      normalize(i * 2 + 1, point.z)
      normalize(dir, Math.sin(point.yaw * radians))
      normalize(dir + 1, Math.cos(point.yaw * radians))
      point.searchedX = point.x
      point.searchedZ = point.z
    }
    if (pose && debug.tick > 0) {
      pose.writeQuery(query, poseOffset, state.x, state.z, debug.facing)
      // Pose channels are in metres and m/s until the database normalizes them.
      for (let i = poseOffset; i < rootOffset; i++) normalize(i, query[i])
      const theta = debug.facing * radians
      normalize(rootOffset, Math.cos(theta) * state.vx - Math.sin(theta) * state.vz)
      normalize(rootOffset + 1, Math.sin(theta) * state.vx + Math.cos(theta) * state.vz)
    } else {
      const offset = currentFrame * dimension
      for (let i = poseOffset; i < dimension; i++) query[i] = features[offset + i]
    }
  }

  function step(input: Readonly<GroundInput>, dt = debug.tick === 0 ? startupTime : stepTime, now = f(debug.tick / kinemaInputHz)) {
    elapsedTime = now
    const desired = intent.step(input, dt)
    const desiredSpeed = Math.hypot(desired.vx, desired.vz)
    const currentSpeed = rootSpeed[frameAt(frames, clips[debug.clip], debug.phase)]
    const strideTarget = desiredSpeed >= 0.25 && currentSpeed >= 0.25
      ? Math.min(1.3, Math.max(0.75, desiredSpeed / currentSpeed)) : 1
    debug.stride = f(debug.stride + f(f(strideTarget - debug.stride) * f(1 - f(Math.exp(f(-10 * dt))))))
    const before = debug.phase
    clock += f(dt * debug.stride)
    debug.phase = localClock(clock, clips[debug.clip])

    const record = history[historyCount++ % historySize]
    record.time = now
    record.x = state.x
    record.z = state.z
    record.yaw = state.yaw

    const targetYaw = desiredSpeed > 0.001 ? Math.atan2(desired.vx, desired.vz) / radians : state.yaw
    debug.facing = desiredSpeed >= 0.3 ? heading.turn(desired.vx, desired.vz, f(360 * dt)) : state.yaw
    const deviation = writeTrajectory(desired.vx, desired.vz, targetYaw)
    sinceSearch = f(sinceSearch + dt)
    if (sinceSearch >= f(0.06) && deviation > f(0.2)) searchTimer = 0
    searchTimer = f(searchTimer - dt)
    debug.jumped = false
    if (searchTimer <= 0) {
      searchTimer = f(searchTimer + searchInterval)
      sinceSearch = 0
      debug.searches++
      const currentFrame = frameAt(frames, clips[debug.clip], debug.phase)
      writeQuery(currentFrame)
      const candidate = findBest(currentFrame)
      const sameClip = candidate.ClipIndex === debug.clip
      const candidateCost = debug.totalCost + (sameClip ? 0 : debug.continuationCost * 0.25)
      if ((!sameClip || Math.abs(candidate.Time - debug.phase) > 0.2)
        && candidateCost <= debug.continuationCost * 0.98) {
        debug.clip = candidate.ClipIndex
        clock = candidate.Time
        debug.phase = localClock(clock, clips[debug.clip])
        debug.jumped = true
      }
    }

    const delta = debug.jumped ? zeroDelta : rotateKinemaDelta(curves[debug.clip].between(before, debug.phase), debug.facing)
    heading.applyRootRotation(delta.yaw)
    state = motor.step(debug.facing, delta)
    pose?.sample(debug.clip, debug.phase, debug.jumped, dt, state.x, state.z, state.yaw)
    debug.tick++
    return state
  }

  function writeForecast(path: Float32Array) {
    const theta = debug.facing * radians
    const sin = Math.sin(theta), cos = Math.cos(theta)
    let offset = 0
    for (let i = 0; i < prediction.length; i++) {
      if (prediction[i].time <= 0) continue
      const { x, z } = trajectory[i]
      path[offset] = cos * x + sin * z
      path[offset + 1] = cos * z - sin * x
      const index = 2 * i
      const selectedX = features[debug.selectedFrame * dimension + index] * std[index] + mean[index]
      const selectedZ = features[debug.selectedFrame * dimension + index + 1] * std[index + 1] + mean[index + 1]
      const matched = path.length / 2 + offset
      path[matched] = cos * selectedX + sin * selectedZ
      path[matched + 1] = cos * selectedZ - sin * selectedX
      offset += 2
    }
  }

  return { reset, step, debug, writeForecast }
}
