import {mixGaspLocalJoint} from './blend.ts'

export type GaspLeanPose = Float32Array
export type GaspLeanSamples = readonly [left: GaspLeanPose, neutral: GaspLeanPose, right: GaspLeanPose]
export type GaspLeanWeights = readonly [left: number, neutral: number, right: number]
type GaspSerializedLeanSamples = readonly [readonly number[], readonly number[], readonly number[]]

export interface GaspAdditiveLeanBank {
  walk: GaspSerializedLeanSamples
  run: GaspSerializedLeanSamples
  head: GaspSerializedLeanSamples
}

interface GaspLeanFrame {
  moving: boolean
  velocityX: number
  velocityY: number
  disableCurve: number
  dt: number
}

const f32 = Math.fround
const threshold = .00001
const clamp = (amount: number, minimum: number, maximum: number) => Math.min(maximum, Math.max(minimum, amount))

/** Update_AdditiveLean choosing the forward entry of its movement-direction switch. */
export function gaspForwardLeanAmount(vx: number, vy: number, ax: number, ay: number) {
  const speed = Math.hypot(vx, vy)
  const lateralAcceleration = speed >= .0001 ? (vx * ay - vy * ax) / speed : ay
  const divisor = 500 + 300 * clamp((speed - 200) / 120, 0, 1)
  return f32(clamp(lateralAcceleration / divisor, -1, 1))
}

/** Stock lean blendspaces have a static pose at each of the −1, 0, +1 forward-movement samples. */
export function createGaspLeanWeights(smoothingSpeed: number) {
  const values: [number, number, number] = [0, 0, 0]
  const rates: [number, number, number] = [0, 0, 0]
  const targets: [number, number, number] = [0, 0, 0]
  const smoothingTime = f32(1 / f32(Math.E * f32(smoothingSpeed)))
  const frequency = f32(2 / smoothingTime)

  function reset() {
    values.fill(0)
    rates.fill(0)
  }

  function step(input: number, dt: number): GaspLeanWeights {
    const lean = clamp(input, -1, 1)
    targets[0] = f32(Math.max(0, -lean))
    targets[1] = f32(1 - Math.abs(lean))
    targets[2] = f32(Math.max(0, lean))

    dt = f32(dt)
    const a = f32(frequency * dt), square = f32(a * a)
    const decay = f32(1 / f32(f32(f32(1 + f32(f32(1.00746054) * a)) +
      f32(f32(.45053901) * square)) + f32(f32(.25724632) * f32(square * a))))
    let remaining = 0
    for (let i = 0; i < values.length; i++) {
      const error = f32(values[i] - targets[i])
      const adjustment = f32(f32(rates[i] + f32(error * frequency)) * dt)
      const value = f32(targets[i] + f32(f32(error + adjustment) * decay))
      if (value > threshold) {
        values[i] = value
        rates[i] = f32(f32(rates[i] - f32(adjustment * frequency)) * decay)
        remaining = f32(remaining + value)
      } else {
        values[i] = 0
        rates[i] = 0
      }
    }

    if (remaining <= threshold) {
      values[0] = targets[0]
      values[1] = targets[1]
      values[2] = targets[2]
      rates.fill(0)
    } else if (Math.abs(remaining - 1) > threshold) {
      for (let i = 0; i < values.length; i++) values[i] = f32(values[i] / remaining)
    }
    return values
  }

  return {reset, step}
}

export function mixGaspLeanSamples(samples: GaspLeanSamples, weights: GaspLeanWeights, result: GaspLeanPose) {
  for (let i = 0; i < result.length; i += 7) {
    for (let axis = 0; axis < 3; axis++) {
      const item = i + axis
      result[item] = samples[0][item] * weights[0] + samples[1][item] * weights[1] + samples[2][item] * weights[2]
    }
    const rotation = i + 3
    const left = samples[0][rotation + 3] < 0 ? -weights[0] : weights[0]
    const center = samples[1][rotation + 3] < 0 ? -weights[1] : weights[1]
    const right = samples[2][rotation + 3] < 0 ? -weights[2] : weights[2]
    let squaredNorm = 0
    for (let j = rotation; j < rotation + 4; j++) {
      const value = samples[0][j] * left + samples[1][j] * center + samples[2][j] * right
      result[j] = value
      squaredNorm += value ** 2
    }
    const normalize = 1 / Math.sqrt(squaredNorm)
    for (let j = rotation; j < rotation + 4; j++) result[j] *= normalize
  }
}

function multiplyRotation(a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number,
  out: Float32Array | Float64Array, k: number, inverseA = false,
) {
  const sign = inverseA ? -1 : 1
  const x = a[i] * sign, y = a[i + 1] * sign, z = a[i + 2] * sign, w = a[i + 3]
  const bx = b[j], by = b[j + 1], bz = b[j + 2], bw = b[j + 3]
  out[k] = w * bx + x * bw + y * bz - z * by
  out[k + 1] = w * by - x * bz + y * bw + z * bx
  out[k + 2] = w * bz + x * by - y * bx + z * bw
  out[k + 3] = w * bw - x * bx - y * by - z * bz
}

/** FAnimationRuntime mesh-space rotation additive with translations kept local. */
export function createGaspMeshAdditive(parents: readonly number[]) {
  const baseMesh = new Float64Array(parents.length * 4)
  const additiveMesh = new Float64Array(baseMesh.length)
  const withoutLean = new Float32Array(parents.length * 7)
  const body = new Float32Array(withoutLean.length)

  function accumulate(pose: GaspLeanPose, additive: GaspLeanPose) {
    for (let bone = 0; bone < parents.length; bone++) {
      const source = bone * 7, rotation = source + 3, target = bone * 4, parent = parents[bone] * 4
      if (parent < 0) {
        for (let axis = 0; axis < 4; axis++) baseMesh[target + axis] = pose[rotation + axis]
      } else {
        multiplyRotation(baseMesh, parent, pose, rotation, baseMesh, target)
      }
      multiplyRotation(additive, rotation, baseMesh, target, additiveMesh, target)
      if (parent < 0) {
        for (let axis = 0; axis < 4; axis++) pose[rotation + axis] = additiveMesh[target + axis]
      } else {
        multiplyRotation(additiveMesh, parent, additiveMesh, target, pose, rotation, true)
      }
      const inverseLength = 1 / Math.hypot(pose[rotation], pose[rotation + 1], pose[rotation + 2], pose[rotation + 3])
      for (let axis = 0; axis < 4; axis++) pose[rotation + axis] *= inverseLength
      for (let axis = 0; axis < 3; axis++) pose[source + axis] += additive[source + axis]
    }
  }

  function apply(pose: GaspLeanPose, walk: GaspLeanPose, run: GaspLeanPose, head: GaspLeanPose | undefined,
    runAlpha: number, movingAlpha: number, disableAlpha: number,
  ) {
    if (movingAlpha <= threshold || disableAlpha >= 1 - threshold) return
    withoutLean.set(pose)
    if (runAlpha <= threshold) accumulate(pose, walk)
    else if (runAlpha >= 1 - threshold) accumulate(pose, run)
    else {
      body.set(walk)
      for (let i = 0; i < body.length; i += 7) mixGaspLocalJoint(body, run, i, runAlpha)
      accumulate(pose, body)
    }
    if (head) accumulate(pose, head)
    if (movingAlpha < 1 - threshold) {
      for (let i = 0; i < pose.length; i += 7) mixGaspLocalJoint(pose, withoutLean, i, 1 - movingAlpha)
    }
    if (disableAlpha > threshold) {
      for (let i = 0; i < pose.length; i += 7) mixGaspLocalJoint(pose, withoutLean, i, disableAlpha)
    }
  }

  return {apply, accumulate}
}

function interpolate(current: number, target: number, speed: number, dt: number) {
  const difference = f32(target - current)
  return Math.abs(difference) < .0001 ? target : f32(current + f32(difference * Math.min(f32(dt * speed), 1)))
}

/** Native grounded AdditiveLeans branch weights. The curve is read from the previous evaluated pose. */
export function createGaspLeanState() {
  let velocityX = 0, velocityY = 0, disableCurve = 0
  let moving: boolean | undefined, previousMove = 0, moveProgress = 1, moveRemaining = 0
  let runInitialized = false, disableInitialized = false
  const state = {amount: 0, runAlpha: 0, movingAlpha: 0, disableAlpha: 0}

  function reset() {
    velocityX = velocityY = disableCurve = 0
    moving = undefined
    previousMove = moveRemaining = 0
    moveProgress = 1
    runInitialized = disableInitialized = false
    state.amount = state.runAlpha = state.movingAlpha = state.disableAlpha = 0
  }

  function step(input: Readonly<GaspLeanFrame>) {
    const dt = f32(input.dt)
    if (dt > 0) {
      state.amount = gaspForwardLeanAmount(input.velocityX, input.velocityY,
        (input.velocityX - velocityX) / dt, (input.velocityY - velocityY) / dt)
    }
    velocityX = input.velocityX
    velocityY = input.velocityY
    state.disableAlpha = disableInitialized ? interpolate(state.disableAlpha, disableCurve, 5, dt) : disableCurve
    disableInitialized = true
    disableCurve = f32(clamp(input.disableCurve, 0, 1))

    if (state.disableAlpha >= 1 - threshold) return state
    if (moving !== input.moving) {
      previousMove = state.movingAlpha
      moveRemaining = moving === undefined ? 0 : f32(f32(.3) * Math.abs(f32(Number(input.moving) - previousMove)))
      moveProgress = 0
      moving = input.moving
    }
    if (moveRemaining > dt) {
      moveProgress = f32(moveProgress + f32(f32(f32(1 - moveProgress) / moveRemaining) * dt))
      moveRemaining = f32(moveRemaining - dt)
    } else {
      moveProgress = 1
      moveRemaining = 0
    }
    const ease = f32(f32(moveProgress * moveProgress) * f32(3 - 2 * moveProgress))
    state.movingAlpha = f32(previousMove + f32(f32(Number(moving) - previousMove) * ease))
    if (state.movingAlpha > threshold) {
      const speed = f32(Math.hypot(velocityX, velocityY))
      const target = clamp(f32(f32(speed - 200) / 120), 0, 1)
      state.runAlpha = runInitialized ? interpolate(state.runAlpha, target, 10, dt) : target
      runInitialized = true
    }
    return state
  }

  return {reset, step}
}

/** The stock velocity-facing ground layer is evaluated after Blend Stack and before Offset Root Bone. */
export function createGaspAdditiveLeans(parents: readonly number[], bank: Readonly<GaspAdditiveLeanBank>) {
  const poseSize = parents.length * 7
  function configure(poses: GaspSerializedLeanSamples, smoothing: number) {
    if (poses.some(pose => pose.length !== poseSize)) throw new RangeError('GASP additive pose has a different skeleton')
    const samples: GaspLeanSamples = [Float32Array.from(poses[0]), Float32Array.from(poses[1]), Float32Array.from(poses[2])]
    return {samples, weights: createGaspLeanWeights(smoothing), pose: new Float32Array(poseSize)}
  }
  const walk = configure(bank.walk, 1.2), run = configure(bank.run, 1.2), head = configure(bank.head, 1.75)
  const meshAdditive = createGaspMeshAdditive(parents)
  const controls = createGaspLeanState()

  function reset() {
    controls.reset()
    walk.weights.reset()
    run.weights.reset()
    head.weights.reset()
  }

  function apply(local: GaspLeanPose, input: Readonly<GaspLeanFrame>) {
    const {amount, movingAlpha, runAlpha, disableAlpha} = controls.step(input)
    if (disableAlpha >= 1 - threshold || movingAlpha <= threshold) return
    if (runAlpha < 1 - threshold) mixGaspLeanSamples(walk.samples, walk.weights.step(amount, input.dt), walk.pose)
    if (runAlpha > threshold) mixGaspLeanSamples(run.samples, run.weights.step(amount, input.dt), run.pose)
    mixGaspLeanSamples(head.samples, head.weights.step(amount, input.dt), head.pose)
    meshAdditive.apply(local, walk.pose, run.pose, head.pose, runAlpha, movingAlpha, disableAlpha)
  }

  return {reset, apply}
}
