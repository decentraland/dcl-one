import {add, cross, dot, inverse, length, mul, normal, rotate, scale, sub, type Quat, type Vec} from '../itsashn-math.ts'
import {mixGaspLocalJoint} from './blend.ts'
import {composeGaspWorldPose} from './clip-library.ts'

interface StrideMotion {
  hasMotion: boolean
  x: number
  y: number
  z: number
}

interface StrideInput {
  dt: number
  alpha: number
  speedCm: number
  slot?: number
}

const origin = [0, 0, 0, 0, 0, 0, 1] as const
const weightThreshold = .00001
const f32 = Math.fround
const springStep = f32(1 / 60)
const position = (pose: Float32Array, i: number): Vec => [pose[i], pose[i + 1], pose[i + 2]]
const rotation = (pose: Float32Array, i: number): Quat => [pose[i + 3], pose[i + 4], pose[i + 5], pose[i + 6]]

function safeNormal(vector: Vec): Vec {
  const squared = dot(vector, vector)
  return squared < 1e-8 ? [0, 0, 0] : scale(vector, 1 / Math.sqrt(squared))
}

function betweenNormals(from: Vec, to: Vec): Quat {
  const w = 1 + dot(from, to)
  if (w >= .000001) {
    const [x, y, z] = cross(from, to)
    return normal([x, y, z, w])
  }
  const [x, y, z] = from
  return normal(Math.abs(x) > Math.abs(y) ? [-z, 0, x, 0] : [0, -z, y, 0])
}

function pelvisSpring() {
  const p: Vec = [0, 0, 0], v: Vec = [0, 0, 0]
  let time = 0, moving = false
  function integrate(target: Vec, step: number) {
    const half = step * .5, sixth = f32(1 / 6)
    for (let i = 0; i < 3; i++) {
      const a = target[i] - p[i] - 2 * v[i]
      const vb = v[i] + a * half
      const b = target[i] - (p[i] + v[i] * half) - 2 * vb
      const vc = v[i] + b * half
      const c = target[i] - (p[i] + vb * half) - 2 * vc
      const vd = v[i] + c * step
      const d = target[i] - (p[i] + vc * step) - 2 * vd
      p[i] += sixth * (v[i] + 2 * (vb + vc) + vd) * step
      v[i] += sixth * (a + 2 * (b + c) + d) * step
    }
  }
  const nearTarget = (target: Vec) => p.every((value, i) => Math.abs(value - target[i]) <= .001)
  return {
    step(target: Vec, dt: number) {
      if (dt <= 0 || !moving && nearTarget(target)) return p
      moving = true
      time = Math.min(f32(time + dt), f32(.1))
      const steps = Math.min(4, Math.trunc(f32(time / springStep)))
      time = f32(time - f32(steps * springStep))
      for (let i = 0; i < steps; i++) integrate(target, springStep)
      if (time > 0 && time < springStep) {
        integrate(target, time)
        time = 0
      }
      if (nearTarget(target) && v.every(value => Math.abs(value) <= .01)) {
        for (let i = 0; i < 3; i++) p[i] = target[i]
        v.fill(0)
        time = 0
        moving = false
      }
      return p
    }
  }
}

/** Stock GASP 5.8 Blend Stack Copy Bone and graph-mode Stride Warping on a horizontal floor. */
export function createGaspStrideWarp(bones: readonly string[], parents: readonly number[]) {
  const index = (name: string) => {
    const i = bones.indexOf(name)
    if (i < 0) throw new RangeError('Missing GASP Stride Warping bone: ' + name)
    return i
  }
  const pelvis = index('pelvis'), ikRoot = index('ik_foot_root')
  const pelvisOffset = pelvis * 7
  const pelvisParent = parents[pelvis] * 7
  const ikParent = ikRoot * 7
  const legs = ['l', 'r'].map(side => {
    const thigh = index('thigh_' + side), foot = index('foot_' + side), ik = index('ik_foot_' + side)
    if (parents[thigh] !== pelvis || parents[ik] !== ikRoot || pelvisParent < 0) {
      throw new RangeError('Unsupported GASP Stride Warping hierarchy')
    }
    return {thigh: thigh * 7, foot: foot * 7, ik: ik * 7}
  })
  const component = new Float32Array(bones.length * 7)
  const target = new Float32Array(component.length)
  type Sample = {direction: Vec, scale?: number, spring: ReturnType<typeof pelvisSpring>}
  let players = new WeakMap<object, Sample>()
  const springs = new Map<number, ReturnType<typeof pelvisSpring>>()

  function reset() {
    players = new WeakMap()
    springs.clear()
  }

  function setLocal(local: Float32Array, joint: number, at: Vec, orientation: Quat,
    parentPosition: Vec, parentRotation: Quat, alpha: number) {
    const undoParent = inverse(parentRotation)
    target.set(rotate(undoParent, sub(at, parentPosition)), joint)
    target.set(normal(mul(undoParent, orientation)), joint + 3)
    if (alpha >= 1 - weightThreshold) local.set(target.subarray(joint, joint + 7), joint)
    else mixGaspLocalJoint(local, target, joint, alpha)
  }

  function apply(player: object, local: Float32Array, motion: StrideMotion, input: Readonly<StrideInput>) {
    composeGaspWorldPose(local, parents, origin, component)
    const ikParentPosition = position(component, ikParent), ikParentRotation = rotation(component, ikParent)
    // Both Copy Bone nodes set the component-space transforms before warping the IK targets.
    for (const {foot, ik} of legs) {
      setLocal(local, ik, position(component, foot), rotation(component, foot), ikParentPosition, ikParentRotation, 1)
    }
    const alpha = Math.min(input.alpha, 1)
    if (alpha <= weightThreshold || !motion.hasMotion) return

    let playerState = players.get(player)
    if (!playerState) {
      const spring = (input.slot === undefined ? undefined : springs.get(input.slot)) ?? pelvisSpring()
      if (input.slot !== undefined) springs.set(input.slot, spring)
      playerState = {direction: [1, 0, 0], spring}
      players.set(player, playerState)
    }
    const dt = f32(input.dt)
    const distance = Math.hypot(motion.x, motion.y, motion.z)
    if (distance * distance >= 1e-8) playerState.direction = [motion.x / distance, motion.y / distance, 0]
    // The graph clamps stride scale, interpolates it, and scales the root motion attribute
    // by the result even during partial skeletal-control alpha.
    const rootSpeed = dt <= 1e-4 ? 0 : f32(distance / dt)
    const requested = rootSpeed <= 10 ? 1 : Math.max(0, Math.min(1, f32(input.speedCm / rootSpeed)))
    const previous = playerState.scale
    const strideScale = previous === undefined || Math.abs(requested - previous) < .0001 ?
      requested : f32(previous + f32(f32(requested - previous) * Math.min(f32(10 * dt), 1)))
    playerState.scale = strideScale
    motion.x *= strideScale
    motion.y *= strideScale
    motion.z *= strideScale

    const initial = position(component, pelvisOffset)
    const pelvisRotation = rotation(component, pelvisOffset)
    const originalFeet = legs.map(({foot}) => position(component, foot))
    const thighs = legs.map(({thigh}) => position(component, thigh))
    const warped = originalFeet.map((foot, i) => {
      // With vertical gravity the stride plane passes through the thigh XY at foot height.
      const projected = dot(sub(foot, thighs[i]), playerState.direction)
      return add(foot, scale(playerState.direction, projected * (strideScale - 1)))
    })
    const reach = originalFeet.map(foot => f32(length(sub(foot, initial))))
    let pelvisGoal = initial
    for (let i = 0; i < 3; i++) {
      const left = add(warped[0], scale(safeNormal(sub(pelvisGoal, warped[0])), reach[0]))
      const right = add(warped[1], scale(safeNormal(sub(pelvisGoal, warped[1])), reach[1]))
      const adjustment = scale(add(left, right), .5)
      const converged = length(sub(adjustment, pelvisGoal)) <= .01
      pelvisGoal = adjustment
      if (converged) break
    }
    const pull = scale(playerState.spring.step(sub(pelvisGoal, initial), dt), .5)
    const pullLength = length(pull)
    const pelvisDelta = pullLength >= 10 ? scale(pull, 10 / pullLength) : pull
    const adjustedPelvis = add(initial, pelvisDelta)
    setLocal(local, pelvisOffset, adjustedPelvis, pelvisRotation,
      position(component, pelvisParent), rotation(component, pelvisParent), alpha)

    for (const [i, {thigh, foot, ik}] of legs.entries()) {
      const adjustedThigh = add(thighs[i], pelvisDelta)
      const originalRay = sub(originalFeet[i], thighs[i])
      const desiredRay = sub(warped[i], adjustedThigh)
      const desiredDirection = safeNormal(desiredRay)
      const thighRotation = mul(betweenNormals(safeNormal(originalRay), desiredDirection), rotation(component, thigh))
      setLocal(local, thigh, adjustedThigh, thighRotation, adjustedPelvis, pelvisRotation, alpha)

      const fkLength = f32(length(originalRay)), ikLength = f32(length(desiredRay))
      const adjustedFoot = ikLength > fkLength ? add(adjustedThigh, scale(desiredDirection, fkLength)) : warped[i]
      setLocal(local, ik, adjustedFoot, rotation(component, foot), ikParentPosition, ikParentRotation, alpha)
    }
  }

  return {apply, reset}
}
