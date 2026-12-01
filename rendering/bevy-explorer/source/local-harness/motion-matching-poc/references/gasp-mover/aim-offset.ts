import {createGaspMeshAdditive} from './additive-leans.ts'
import {gaspInvExp} from './offset-root.ts'
import {angleDelta} from './pose-history.ts'
import type {GaspMoverRotationMode} from './ground.ts'

export type GaspAimOffsetBank = {
  yawSamples: readonly (readonly number[])[]
  blendCurve: readonly number[]
  boneBlendWeights: readonly number[]
}

const degrees = 180 / Math.PI
const float = Math.fround
const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x))

/** Character yaw in the stock graph is +90° from the offset root axis. */
export function gaspAimOffsetYaw(aimYaw: number, offsetRootYaw: number) {
  return float(angleDelta(aimYaw, offsetRootYaw + Math.PI / 2) * degrees)
}

function normalized(pose: Float32Array, i: number) {
  const scale = 1 / Math.hypot(pose[i], pose[i + 1], pose[i + 2], pose[i + 3])
  for (let axis = 0; axis < 4; axis++) pose[i + axis] *= scale
}

function readRelativeRotation(a: Float32Array, b: Float32Array, i: number, out: Float64Array) {
  const x = a[i], y = a[i + 1], z = a[i + 2], w = a[i + 3]
  const u = -b[i], v = -b[i + 1], t = -b[i + 2], s = b[i + 3]
  const qx = w * u + x * s + y * t - z * v
  const qy = w * v - x * t + y * s + z * u
  const qz = w * t + x * v - y * u + z * s
  const qw = w * s - x * u - y * v - z * t
  const length = Math.hypot(qx, qy, qz)
  const scale = length > 1e-8 ? 2 * Math.atan2(length, Math.abs(qw)) / length : 2
  const shortest = qw < 0 ? -scale : scale
  out[0] = qx * shortest
  out[1] = qy * shortest
  out[2] = qz * shortest
}

function applyRotation(pose: Float32Array, i: number, x: number, y: number, z: number) {
  const angle = Math.hypot(x, y, z)
  const half = angle / 2
  const scale = angle > 1e-8 ? Math.sin(half) / angle : .5
  x *= scale
  y *= scale
  z *= scale
  const w = Math.cos(half)
  const u = pose[i], v = pose[i + 1], t = pose[i + 2], s = pose[i + 3]
  pose[i] = w * u + x * s + y * t - z * v
  pose[i + 1] = w * v - x * t + y * s + z * u
  pose[i + 2] = w * t + x * v - y * u + z * s
  pose[i + 3] = w * s - x * u - y * v - z * t
  normalized(pose, i)
}

function idlePose(pose: Float32Array) {
  pose.fill(0)
  for (let i = 6; i < pose.length; i += 7) pose[i] = 1
}

function decay(difference: number, rate: number) {
  const safeRate = Math.abs(rate) >= 1e-4 ? rate : rate < 0 ? -1e-4 : 1e-4
  return .69314718056 / clamp(difference / safeRate, .05, 1)
}

/** Stock AimOffset's static yaw grid and additive Dead Blending while entering or leaving Aim/Strafe. */
export function createGaspAimOffset(parents: readonly number[], bank: Readonly<GaspAimOffsetBank>) {
  const size = parents.length * 7
  if (bank.yawSamples.length !== 5 || bank.yawSamples.some(pose => pose.length !== size) || bank.blendCurve.length < 2 ||
    bank.boneBlendWeights.length !== parents.length || bank.boneBlendWeights.some(weight => !Number.isFinite(weight) || weight <= 0)) {
    throw new RangeError('GASP aim offset bank does not match the stock yaw grid')
  }
  const grid = bank.yawSamples.map(sample => Float32Array.from(sample))
  const mesh = createGaspMeshAdditive(parents)
  const result = new Float32Array(size), source = new Float32Array(size), extrapolated = new Float32Array(size)
  let current = new Float32Array(size), previous = new Float32Array(size)
  const translationRates = new Float32Array(parents.length * 3), rotationRates = new Float32Array(translationRates.length)
  const translationDecay = new Float32Array(translationRates.length), rotationDecay = new Float32Array(translationRates.length)
  const relative = new Float64Array(3), targetRelative = new Float64Array(3), motion = new Float64Array(3)
  const maxDurationScale = 1 / Math.min(1, ...bank.boneBlendWeights)
  let smoothYaw = 0, springRate = 0, angle = 0, enabled = false, age = 0, duration = 0, pastDt = 0
  reset(0)

  function reset(yaw: number) {
    smoothYaw = yaw
    springRate = angle = age = duration = pastDt = 0
    enabled = false
    idlePose(current)
    idlePose(previous)
  }

  function stepYaw(targetYaw: number, dt: number) {
    const time = float(dt), frequency = 10
    const error = angleDelta(smoothYaw, targetYaw)
    const adjustment = (springRate + error * frequency) * time
    const damping = gaspInvExp(float(time * frequency))
    smoothYaw = angleDelta(targetYaw + damping * (error + adjustment), 0)
    springRate = damping * (springRate - adjustment * frequency)
    return smoothYaw
  }

  function sample(yaw: number) {
    const gridIndex = clamp((yaw + 90) / 45, 0, 4)
    const before = Math.floor(gridIndex), after = Math.min(before + 1, 4), fraction = gridIndex - before
    const a = grid[before], b = grid[after]
    for (let i = 0; i < size; i += 7) {
      for (let axis = 0; axis < 3; axis++) result[i + axis] = a[i + axis] + (b[i + axis] - a[i + axis]) * fraction
      let dot = 0
      for (let axis = 3; axis < 7; axis++) dot += a[i + axis] * b[i + axis]
      const signedWeight = dot < 0 ? -fraction : fraction
      for (let axis = 3; axis < 7; axis++) result[i + axis] = a[i + axis] * (1 - fraction) + b[i + axis] * signedWeight
      normalized(result, i + 3)
    }
  }

  function startBlend(on: boolean) {
    age = 0
    duration = on ? .75 : 1.5
    source.set(current)
    const rateFactor = pastDt > 0 ? 1 / pastDt : 0
    for (let bone = 0; bone < parents.length; bone++) {
      const p = bone * 7, v = bone * 3
      readRelativeRotation(current, previous, p + 3, relative)
      readRelativeRotation(result, current, p + 3, targetRelative)
      const translationFactor = Math.min(rateFactor, 500 / Math.hypot(
        current[p] - previous[p], current[p + 1] - previous[p + 1], current[p + 2] - previous[p + 2]))
      const rotationFactor = Math.min(rateFactor, 2 * Math.PI / Math.hypot(relative[0], relative[1], relative[2]))
      for (let axis = 0; axis < 3; axis++) {
        const translation = translationRates[v + axis] = (current[p + axis] - previous[p + axis]) * translationFactor
        const rotation = rotationRates[v + axis] = relative[axis] * rotationFactor
        translationDecay[v + axis] = decay(result[p + axis] - current[p + axis], translation)
        rotationDecay[v + axis] = decay(targetRelative[axis], rotation)
      }
    }
  }

  function blend() {
    extrapolated.set(source)
    for (let bone = 0; bone < parents.length; bone++) {
      // The FastHead_Weight profile scales the inverse duration of each bone.
      const progress = age * bank.boneBlendWeights[bone] / duration
      if (progress >= 1) continue
      const curveIndex = progress * (bank.blendCurve.length - 1)
      const lower = Math.floor(curveIndex), upper = lower + 1
      const weight = 1 - clamp(bank.blendCurve[lower] + (bank.blendCurve[upper] - bank.blendCurve[lower]) * (curveIndex - lower), 0, 1)
      if (weight <= 0) continue
      const p = bone * 7, v = bone * 3
      for (let axis = 0; axis < 3; axis++) {
        const t = translationDecay[v + axis], r = rotationDecay[v + axis]
        const translated = source[p + axis] + translationRates[v + axis] / t * (1 - gaspInvExp(float(t * age)))
        result[p + axis] += weight * (translated - result[p + axis])
        motion[axis] = rotationRates[v + axis] / r * (1 - gaspInvExp(float(r * age)))
      }
      applyRotation(extrapolated, p + 3, motion[0], motion[1], motion[2])
      readRelativeRotation(extrapolated, result, p + 3, relative)
      applyRotation(result, p + 3, relative[0] * weight, relative[1] * weight, relative[2] * weight)
    }
  }

  function update(targetYaw: number, rootYaw: number, mode: GaspMoverRotationMode | undefined, moving: boolean, dt: number) {
    const nextAngle = gaspAimOffsetYaw(smoothYaw, rootYaw)
    const next = !!mode && mode !== 'movement' && Math.abs(gaspAimOffsetYaw(targetYaw, rootYaw)) <= (moving ? 180 : 110) &&
      Math.abs(nextAngle - angle) < 135
    angle = nextAngle
    if (!next) {
      smoothYaw = targetYaw
      springRate = 0
    }
    if (next) sample(angle)
    else if (enabled || age < duration * maxDurationScale) idlePose(result)
    else {
      pastDt = dt
      return false
    }
    if (enabled !== next) startBlend(next)
    enabled = next
    age = float(age + dt)
    if (age < duration * maxDurationScale) blend()
    else if (!enabled) idlePose(current)
    const swap = previous
    previous = current
    current = swap
    current.set(result)
    pastDt = dt
    return enabled
  }

  function apply(localPose: Float32Array) {
    if (enabled || age < duration * maxDurationScale) mesh.accumulate(localPose, current)
  }

  return {reset, stepYaw, update, apply}
}
