// Ground contact and analytic IK adapted from ItsAshn's MIT-licensed MMFootIK and MMIK.
// Copyright (c) 2026 ItsAshn. See the full notice in itsashn.ts.
import {
  add, cross, decay, dot, fk, identity, inverse, length, mul, normal,
  qExp, rotate, scale, sub, unit, yawQ, zero, type Pose, type Vec
} from './itsashn-math'

export type ItsAshnFeet = {
  legs: [number, number, number][]
  hips: number
  footLocking: boolean
  groundAlignment: boolean
  maxLockSpeed: number
  unlockHalfLife: number
  minContactTime: number
  releaseDistance: number
}

const clampCos = (n: number) => Math.max(-1, Math.min(1, n))

export function itsAshnFeet(cfg: ItsAshnFeet, parents: number[]) {
  function resetLeg() {
    return {locked: false, lock: zero(), offset: zero(), vel: zero(), time: 0}
  }
  const legs = cfg.legs.map(resetLeg)

  function reset() {
    for (const leg of legs) Object.assign(leg, resetLeg())
  }

  // The ground in this SDK lane is level and at model foot height. Native Godot's
  // interpolated transform is the preceding tick with --fixed-fps 60.
  function apply(local: Pose, global: Pose, root: Vec, rootYaw: number, bodyYaw: number,
    speed: number, contacts: readonly boolean[], dt: number) {
    const world = yawQ(rootYaw), inv = inverse(world)
    const fwd = rotate(yawQ(bodyYaw - rootYaw), [0, 0, 1])
    fk(local, global, parents)
    for (const [i, bones] of cfg.legs.entries()) {
      const leg = legs[i], foot = add(root, rotate(world, global.p[bones[2]]))
      const contact = cfg.footLocking && speed < cfg.maxLockSpeed && contacts[i]
      leg.time = contact ? leg.time + dt : 0
      if (leg.locked) {
        leg.lock[1] = foot[1]
        leg.offset = sub(leg.lock, foot)
        if (!contact || length(leg.offset) > cfg.releaseDistance) {
          leg.locked = false
          leg.vel = zero()
        }
      } else if (contact && leg.time >= cfg.minContactTime) {
        leg.locked = true
        leg.lock = add(foot, leg.offset)
      }
      if (!leg.locked) [leg.offset, leg.vel] = decay(leg.offset, leg.vel, cfg.unlockHalfLife, dt)
      solve(local, global, parents, bones, add(global.p[bones[2]], rotate(inv, leg.offset)), fwd)
    }
  }
  return {reset, apply}
}

function solve(local: Pose, global: Pose, parents: number[], [ia, ib, ic]: [number, number, number],
  target: Vec, hint: Vec) {
  const a = global.p[ia], b = global.p[ib], c = global.p[ic]
  if (length(sub(c, target)) <= 1e-4) return
  const qa = global.q[ia], qb = global.q[ib], qc = global.q[ic]
  const dab = sub(b, a), dbc = sub(c, b), dac = sub(c, a), dat = sub(target, a)
  const lab = length(dab), lcb = length(dbc)
  const lat = Math.max(.01, Math.min(length(dat), (lab + lcb) * .999))
  const ac = unit(dac), ab = unit(dab), ba = scale(ab, -1), bc = unit(dbc), at = unit(dat)
  const acAb0 = Math.acos(clampCos(dot(ac, ab)))
  const baBc0 = Math.acos(clampCos(dot(ba, bc)))
  const acAt0 = Math.acos(clampCos(dot(ac, at)))
  const acAb1 = Math.acos(clampCos((lcb ** 2 - lab ** 2 - lat ** 2) / (-2 * lab * lat)))
  const baBc1 = Math.acos(clampCos((lat ** 2 - lab ** 2 - lcb ** 2) / (-2 * lab * lcb)))
  const bend = sub(dab, scale(ac, dot(dab, ac)))
  const axis0 = cross(ac, add(bend, scale(hint, lab * .05)))
  if (dot(axis0, axis0) < 1e-10) return
  const axis1 = cross(dac, dat)
  const aim = dot(axis1, axis1) > 1e-10 ? qExp(scale(rotate(inverse(qa), unit(axis1)), acAt0)) : identity()
  const thigh = qExp(scale(rotate(inverse(qa), unit(axis0)), acAb1 - acAb0))
  const calf = qExp(scale(rotate(inverse(qb), unit(axis0)), baBc1 - baBc0))
  local.q[ia] = normal(mul(local.q[ia], mul(thigh, aim)))
  local.q[ib] = normal(mul(local.q[ib], calf))
  const parent = parents[ia]
  const gThigh = parent >= 0 ? mul(global.q[parent], local.q[ia]) : local.q[ia]
  const gCalf = mul(gThigh, local.q[ib])
  local.q[ic] = normal(mul(inverse(gCalf), qc))
}
