/*! @license MIT
 * Ground controller and matcher adapted from godot-motion-matching.
 * Copyright (c) 2026 ItsAshn
 * https://github.com/ItsAshn/godot-motion-matching/commit/4caa8cd5a7d3ebedc2605b92b284a16c519a4c7a
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import {
  add, angularVelocity, charSpring, decay, fk, identity, inverse, mul, normal,
  qExp, qLog, rotate, scale, slerp, sub, wrap, yawQ, yawSpring, zero,
  type Pose, type Quat, type Vec
} from './itsashn-math'
import { itsAshnFeet, type ItsAshnFeet } from './itsashn-feet'

export type ItsAshnJoint = {name: string, parent: number, rest: Vec}

export type ItsAshnClip = {
  name: string, first: number, count: number, duration: number, loop: boolean, mirror: boolean,
  t0: number, t1: number, tags: number, bias: number, poseFirst: number, poseCount: number
}

export type ItsAshnData = {
  version: 1
  joints: ItsAshnJoint[]
  clips: ItsAshnClip[]
  jointCount: number
  frames: number
  dims: number
  poseHz: number
  bakedHz: number
  trajectoryOffset: number
  trajectoryTimes: number[]
  requiredMask: number
  excludedMask: number
  initialClip: number
  minBlock: number
  maxBlock: number
  rootBone: number
  spine: number[]
  velocityGroups: [number, number][]
  skelPosition: Vec
  skelRotation: Quat
  feet?: ItsAshnFeet
  arrays: Record<string, {offset: number, bytes: number, kind: 'f32' | 'i32' | 'u8'}>
  settings: {
    walk: number, run: number, sprint: number, velocityHalfLife: number, rotationHalfLife: number,
    searchInterval: number, minTransition: number, continueCost: number, continueRatio: number,
    sameClipWindow: number, blendHalfLife: number, mismatchTime: number, warpLimit: number,
    warpSpeedMin: number, warpSpeedMax: number
  }
}

const BLOCKED = 4
const DT = 1 / 60
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x))

export function itsAshnPlayer(data: ItsAshnData, payload: Uint8Array, options?: {feet?: boolean}) {
  if (data.version !== 1 || data.jointCount !== data.joints.length) throw Error('Invalid ItsAshn bake')
  // Scene assets may be read as slices of a larger bundle. The float views need aligned offsets.
  const bytes = payload.byteOffset % 4 === 0 ? payload : payload.slice()
  function array(name: string) {
    const a = data.arrays[name]
    if (a.offset + a.bytes > bytes.byteLength) throw Error('Truncated ItsAshn data: ' + name)
    const offset = bytes.byteOffset + a.offset
    if (a.kind === 'u8') return new Uint8Array(bytes.buffer, offset, a.bytes)
    if (a.kind === 'i32') return new Int32Array(bytes.buffer, offset, a.bytes / 4)
    return new Float32Array(bytes.buffer, offset, a.bytes / 4)
  }

  const [features, mean, norm, segments, smallMin, smallMax, largeMin, largeMax, poses, rootFrames, flags] =
    ['features', 'mean', 'scale', 'segments', 'smallMin', 'smallMax', 'largeMin', 'largeMax', 'pose',
      'rootFrames', 'flags'].map(array)
  const {settings: cfg, clips, jointCount: n, dims, joints, trajectoryTimes} = data
  const parents = joints.map(j => j.parent)
  const feet = data.feet && options?.feet !== false ? itsAshnFeet(data.feet, parents) : undefined
  const state = new Float32Array(7 + 3 * n)
  const orientations = new Float32Array(4 * n)
  const path = new Float32Array(3 * trajectoryTimes.length)
  const query = new Float32Array(dims)
  const trajectory = trajectoryTimes.map(() => ({p: zero(), yaw: 0}))
  const history: {p: Vec, yaw: number, t: number}[] = []
  const makePose = (): Pose => ({p: Array.from({length: n}, zero), q: Array.from({length: n}, identity)})
  const makeOffsets = () => Array.from({length: n}, zero)
  let anim = makePose(), next = makePose()
  const earlier = makePose(), local = makePose(), global = makePose()
  const animVel = makeOffsets(), animAngular = makeOffsets()
  const offPos = makeOffsets(), offVel = makeOffsets(), offRot = makeOffsets(), offAngular = makeOffsets()
  const up = rotate(inverse(data.skelRotation), [0, 1, 0])

  let x = zero(), velocity = zero(), acceleration = zero(), targetVelocity = zero()
  let yaw = 0, turnVelocity = 0, targetYaw = 0, time = 0
  let clip = data.initialClip, phase = clips[clip].t0, count = 0, rate = 1
  let sinceTransition = 0, searchTime = 0, mismatchTime = 0
  let rootDelta: Vec = zero(), rootAngular = 0
  let warp = 0, warpVelocity = 0, previousTarget: Vec | undefined
  let lastFrame = -1, lastCost = 0, leftContact = false, rightContact = false

  function wrapTime(c: ItsAshnClip, t: number) {
    const d = c.duration
    return c.loop && d > 0 ? c.t0 + ((t - c.t0) % d + d) % d : clamp(t, c.t0, c.t1)
  }

  function poseIndex(c: ItsAshnClip, t: number): [number, number, number] {
    const k = clamp(Math.floor((t - c.t0) * data.poseHz), 0, c.poseCount - 1)
    const nextK = Math.min(k + 1, c.poseCount - 1)
    const a = Math.min(c.t0 + k / data.poseHz, c.t1)
    const b = Math.min(c.t0 + nextK / data.poseHz, c.t1)
    return [c.poseFirst + k, c.poseFirst + nextK, b > a ? clamp((t - a) / (b - a), 0, 1) : 0]
  }

  function sample(c: ItsAshnClip, t: number, out: Pose) {
    const [first, next, u] = poseIndex(c, wrapTime(c, t))
    for (let j = 0; j < n; j++) {
      const a = (first * n + j) * 7, b = (next * n + j) * 7
      out.p[j] = [
        poses[a] + u * (poses[b] - poses[a]),
        poses[a + 1] + u * (poses[b + 1] - poses[a + 1]),
        poses[a + 2] + u * (poses[b + 2] - poses[a + 2])
      ]
      out.q[j] = slerp(
        [poses[a + 3], poses[a + 4], poses[a + 5], poses[a + 6]],
        [poses[b + 3], poses[b + 4], poses[b + 5], poses[b + 6]], u)
    }
  }

  function rootFrame(c: ItsAshnClip, t: number): {p: Vec, yaw: number} {
    const [a, b, u] = poseIndex(c, t)
    const i = a * 3, j = b * 3
    return {p: [
      rootFrames[i] + (rootFrames[j] - rootFrames[i]) * u, 0,
      rootFrames[i + 1] + (rootFrames[j + 1] - rootFrames[i + 1]) * u
    ], yaw: rootFrames[i + 2] + wrap(rootFrames[j + 2] - rootFrames[i + 2]) * u}
  }

  function transition(s: number, at: number) {
    const c = clips[s]
    sample(c, at, next)
    sample(c, at - DT, earlier)
    for (let b = 0; b < n; b++) {
      offPos[b] = sub(add(anim.p[b], offPos[b]), next.p[b])
      offVel[b] = sub(add(animVel[b], offVel[b]), scale(sub(next.p[b], earlier.p[b]), 60))
      offRot[b] = qLog(mul(mul(qExp(offRot[b]), anim.q[b]), inverse(next.q[b])))
      offAngular[b] = sub(add(animAngular[b], offAngular[b]), angularVelocity(earlier.q[b], next.q[b], DT))
    }
    ;[anim, next] = [next, anim]
    clip = s
    phase = at
    sinceTransition = 0
    count++
  }

  function reset(heading = 0) {
    x = zero(); velocity = zero(); acceleration = zero(); targetVelocity = zero()
    yaw = -heading; targetYaw = yaw; turnVelocity = 0; time = 0
    clip = data.initialClip; phase = clips[clip].t0; count = 0; rate = 1
    sinceTransition = 0; searchTime = cfg.searchInterval; mismatchTime = 0
    warp = 0; warpVelocity = 0; previousTarget = undefined
    rootDelta = zero(); rootAngular = 0; lastFrame = -1; lastCost = 0
    leftContact = false; rightContact = false
    history.length = 0
    feet?.reset()
    for (const values of [animVel, animAngular, offPos, offVel, offRot, offAngular]) {
      for (let i = 0; i < n; i++) values[i] = zero()
    }
    sample(clips[clip], phase, anim)
    // Godot's idle skeleton callback advances once before its first physics tick.
    sinceTransition += DT
    searchTime += DT
    advance()
    applyPose()
    updateTrajectory()
    publish()
    return state
  }

  function frameAt(c: ItsAshnClip, t: number) {
    // Godot rounds negative halves away from zero. Those are already outside this segment.
    return c.first + clamp(Math.round((t - c.t0) * data.bakedHz), 0, c.count - 1)
  }

  function historyAt(t: number) {
    if (!history.length) return {p: x, yaw}
    if (t <= history[0].t) return history[0]
    for (let i = history.length - 1; i >= 0; i--) {
      const a = history[i]
      if (a.t > t) continue
      const b = history[i + 1]
      if (!b) return a
      const u = (t - a.t) / (b.t - a.t)
      return {p: add(a.p, scale(sub(b.p, a.p), u)), yaw: a.yaw + wrap(b.yaw - a.yaw) * u}
    }
    return history[0]
  }

  function updateTrajectory() {
    for (let i = 0; i < trajectory.length; i++) {
      const t = trajectoryTimes[i]
      if (t <= 0) {
        const h = t < 0 ? historyAt(time + t) : {p: x, yaw}
        trajectory[i].p = h.p
        trajectory[i].yaw = h.yaw
      } else {
        const [p] = charSpring(velocity, acceleration, targetVelocity, cfg.velocityHalfLife, t)
        trajectory[i].p = add(x, p)
        ;[trajectory[i].yaw] = yawSpring(yaw, turnVelocity, targetYaw, cfg.rotationHalfLife, t)
      }
    }
  }

  function search(forced: boolean, excluded: boolean) {
    const c = clips[clip]
    const current = frameAt(c, phase)
    const offset = data.trajectoryOffset
    for (let j = 0; j < offset; j++) query[j] = features[current * dims + j] / norm[j] + mean[j]
    if (Math.abs(rate - 1) > .001) {
      for (const [lo, hi] of data.velocityGroups) for (let j = lo; j < hi; j++) query[j] *= rate
    }
    const iq = yawQ(-yaw)
    for (let i = 0; i < trajectory.length; i++) {
      const target = trajectory[i]
      const p = rotate(iq, sub(target.p, x))
      const d = target.yaw - yaw
      const j = offset + i * 4
      query[j] = p[0]; query[j + 1] = p[2]; query[j + 2] = Math.sin(d); query[j + 3] = Math.cos(d)
    }
    for (let j = 0; j < dims; j++) query[j] = (query[j] - mean[j]) * norm[j]
    const matches = (s: ItsAshnClip) => (s.tags & data.requiredMask) === data.requiredMask && (s.tags & data.excludedMask) === 0
    function frameCost(i: number, goal: number) {
      let cost = clips[segments[i]].bias
      for (let j = 0; j < dims && cost < goal; j++) cost += (query[j] - features[i * dims + j]) ** 2
      return cost
    }
    let best = Infinity, hit = -1
    const canContinue = !excluded && matches(c) && !(flags[current] & BLOCKED)
    if (canContinue) {
      const cc = frameCost(current, Infinity)
      best = forced ? cc : Math.min(cc - cfg.continueCost, cc * (1 - cfg.continueRatio))
    }
    const lo = excluded ? c.first : frameAt(c, phase - cfg.sameClipWindow)
    const hi = excluded ? c.first + c.count - 1 : frameAt(c, phase + cfg.sameClipWindow)
    function tooFar(a: number, b: number, min: ArrayLike<number>, max: ArrayLike<number>) {
      const i = a / b * dims
      let distance = 0
      for (let j = 0; j < dims; j++) {
        const e = Math.max(min[i + j] - query[j], query[j] - max[i + j])
        if (e > 0) {
          distance += e * e
          if (distance >= best) return true
        }
      }
      return distance >= best
    }
    for (let i = 0; i < data.frames; i += data.maxBlock) {
      if (tooFar(i, data.maxBlock, largeMin, largeMax)) continue
      const end = Math.min(i + data.maxBlock, data.frames)
      for (let k = i; k < end; k += data.minBlock) {
        if (tooFar(k, data.minBlock, smallMin, smallMax)) continue
        for (let f = k; f < Math.min(k + data.minBlock, end); f++) {
          if (flags[f] & BLOCKED || (f >= lo && f <= hi) || !matches(clips[segments[f]])) continue
          const cost = frameCost(f, best)
          if (cost < best) {
            best = cost
            hit = f
          }
        }
      }
    }
    if (hit >= 0) {
      const s = segments[hit], chosen = clips[s]
      lastFrame = hit
      transition(s, Math.min(chosen.t0 + (hit - chosen.first) / data.bakedHz, chosen.t1))
    }
    lastCost = best + (hit < 0 && canContinue && !forced ? cfg.continueCost : 0)
  }

  function advance() {
    const c = clips[clip]
    const base = rootFrame(c, phase)
    const t = phase + DT * rate
    phase = wrapTime(c, t)
    const destination = rootFrame(c, phase)
    if (c.loop && t > c.t1) {
      const end = rootFrame(c, c.t1), start = rootFrame(c, c.t0)
      const a = rotate(yawQ(-base.yaw), sub(end.p, base.p))
      const b = rotate(yawQ(end.yaw - base.yaw - start.yaw), sub(destination.p, start.p))
      rootDelta = add(a, b)
      rootAngular = wrap(end.yaw - base.yaw + destination.yaw - start.yaw) / DT
    } else {
      rootDelta = rotate(yawQ(-base.yaw), sub(destination.p, base.p))
      rootAngular = wrap(destination.yaw - base.yaw) / DT
    }
    const animSpeed = Math.hypot(...rootDelta) / DT / Math.max(rate, .001)
    const wanted = Math.hypot(...velocity)
    const goal = animSpeed > .5 && wanted > .3 ? clamp(wanted / animSpeed, cfg.warpSpeedMin, cfg.warpSpeedMax) : 1
    rate += (goal - rate) * (1 - Math.exp(-DT * 10))
    const frameFlags = flags[frameAt(c, phase)]
    leftContact = (frameFlags & 1) !== 0
    rightContact = (frameFlags & 2) !== 0
  }

  function applyPose() {
    sample(clips[clip], phase, next)
    for (let b = 0; b < n; b++) {
      animVel[b] = scale(sub(next.p[b], anim.p[b]), 60)
      animAngular[b] = angularVelocity(anim.q[b], next.q[b], DT)
      ;[offPos[b], offVel[b]] = decay(offPos[b], offVel[b], cfg.blendHalfLife, DT)
      ;[offRot[b], offAngular[b]] = decay(offRot[b], offAngular[b], cfg.blendHalfLife, DT)
      local.p[b] = add(next.p[b], offPos[b])
      local.q[b] = normal(mul(qExp(offRot[b]), next.q[b]))
    }
    ;[anim, next] = [next, anim]
    const v = rotate(yawQ(-yaw), velocity)
    let goal = 0
    if (Math.hypot(...v) > .5 && Math.hypot(...rootDelta) / DT > .5) {
      goal = clamp(wrap(Math.atan2(v[0], v[2]) - Math.atan2(rootDelta[0], rootDelta[2])), -cfg.warpLimit, cfg.warpLimit)
    }
    ;[warp, warpVelocity] = yawSpring(warp, warpVelocity, goal, .15, DT)
    if (Math.abs(warp) < 1e-4) return
    const rb = data.rootBone, p = parents[rb]
    const qr = qExp(scale(up, warp))
    const counter = qExp(scale(up, -warp / data.spine.length))
    if (p < 0) {
      local.q[rb] = mul(qr, local.q[rb])
      local.p[rb] = rotate(qr, local.p[rb])
    } else {
      fk(local, global, parents, p + 1)
      local.q[rb] = mul(mul(mul(inverse(global.q[p]), qr), global.q[p]), local.q[rb])
    }
    for (const b of data.spine) {
      const p = parents[b]
      fk(local, global, parents, p + 1)
      const q = p < 0 ? identity() : global.q[p]
      local.q[b] = mul(mul(mul(inverse(q), counter), q), local.q[b])
    }
  }

  function publish() {
    state[0] = -x[0]; state[1] = x[2]; state[2] = -yaw
    state[3] = -velocity[0]; state[4] = velocity[2]; state[5] = clip; state[6] = count
    fk(local, global, parents)
    const worldQ = yawQ(yaw)
    const skelQ = mul(worldQ, data.skelRotation)
    const skelP = add(x, rotate(worldQ, data.skelPosition))
    for (let b = 0; b < n; b++) {
      const p = add(skelP, rotate(skelQ, global.p[b]))
      const q = mul(skelQ, global.q[b])
      const i = 7 + b * 3, j = b * 4
      state[i] = -p[0]; state[i + 1] = p[1]; state[i + 2] = p[2]
      orientations[j] = q[0]; orientations[j + 1] = -q[1]
      orientations[j + 2] = -q[2]; orientations[j + 3] = q[3]
    }
    for (let i = 0; i < trajectory.length; i++) {
      const p = trajectory[i].p
      const j = i * 3
      path[j] = -p[0]; path[j + 1] = p[1]; path[j + 2] = p[2]
    }
  }

  function step(worldInputX: number, worldInputZ: number, walk = false, sprint = false) {
    const previousRoot = x, previousYaw = yaw
    const intent = Math.hypot(worldInputX, worldInputZ)
    const speed = (sprint ? cfg.sprint : walk ? cfg.walk : cfg.run) / Math.max(1, intent)
    targetVelocity = [-worldInputX * speed, 0, worldInputZ * speed]
    if (Math.hypot(...targetVelocity) > .1) targetYaw = Math.atan2(targetVelocity[0], targetVelocity[2])
    ;[, velocity, acceleration] = charSpring(velocity, acceleration, targetVelocity, cfg.velocityHalfLife, DT)
    const angular = yawSpring(yaw, turnVelocity, targetYaw, cfg.rotationHalfLife, DT)
    yaw = wrap(angular[0]); turnVelocity = angular[1]
    x = add(x, scale(velocity, DT))
    time += DT
    history.push({p: x, yaw, t: time})
    if (time - history[0].t > 2) history.shift()
    updateTrajectory()

    sinceTransition += DT
    searchTime += DT
    const wanted = Math.hypot(...targetVelocity), sim = Math.hypot(...velocity)
    const animSpeed = Math.hypot(...rootDelta) / DT
    const bad = (wanted < .1 && sim < .4 && animSpeed > .4) ||
      (Math.min(wanted, sim) > 1 && animSpeed < .1 && Math.abs(rootAngular) <= .5)
    mismatchTime = bad ? mismatchTime + DT : 0
    const c = clips[clip]
    const finished = !c.loop && phase >= c.t1 - DT * 1.5
    const blocked = Boolean(flags[frameAt(c, phase)] & BLOCKED)
    const mismatch = mismatchTime >= cfg.mismatchTime
    if (mismatch) mismatchTime = 0
    const hard = finished || blocked || mismatch
    const target = sub(trajectory[trajectory.length - 1].p, x)
    const dot = previousTarget ? target[0] * previousTarget[0] + target[2] * previousTarget[2] : 0
    const a = Math.hypot(...target), b = previousTarget ? Math.hypot(...previousTarget) : 0
    const soft = previousTarget !== undefined && (a > .3 || b > .3) && (a * b === 0 || dot / (a * b) < .85 || Math.abs(a - b) > 1)
    previousTarget = target
    if (hard || (sinceTransition >= cfg.minTransition && (soft || searchTime >= cfg.searchInterval))) {
      searchTime = 0
      search(hard, (hard && !c.loop) || mismatch)
    }
    advance()
    applyPose()
    feet?.apply(local, global, previousRoot, previousYaw, yaw, sim, [leftContact, rightContact], DT)
    publish()
    return state
  }

  reset()
  return {state, orientations, path, joints, clips, settings:cfg, reset, step,
    get clipTime() { return phase },
    get debug() { return {rate, warp, rootDelta, rootAngular, lastFrame, lastCost, leftContact, rightContact} }
  }
}
