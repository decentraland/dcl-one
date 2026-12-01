// Spring and quaternion formulas adapted from ItsAshn's MIT-licensed MMMath.
// Copyright (c) 2026 ItsAshn. See the full notice in itsashn.ts.
export type Vec = [number, number, number]
export type Quat = [number, number, number, number]
export type Pose = {p: Vec[], q: Quat[]}

export const zero = (): Vec => [0, 0, 0]
export const identity = (): Quat => [0, 0, 0, 1]
export const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const scale = (a: Vec, s: number): Vec => [a[0] * s, a[1] * s, a[2] * s]
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]
]
export const length = (a: Vec) => Math.hypot(...a)
export const unit = (a: Vec): Vec => scale(a, 1 / (length(a) || 1))

export function wrap(a: number) {
  const wrapped = a - Math.PI * 2 * Math.floor((a + Math.PI) / (Math.PI * 2))
  // Godot wrapf treats values approximately equal to the upper bound as the lower bound.
  return Math.abs(wrapped-Math.PI)<1e-5*Math.max(1,Math.abs(wrapped)) ? -Math.PI : wrapped
}

export function yawQ(yaw: number): Quat {
  return [0, Math.sin(yaw * .5), 0, Math.cos(yaw * .5)]
}

export function mul(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
  ]
}

export function rotate(q: Quat, v: Vec): Vec {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx]
}

export function normal(q: Quat): Quat {
  const k = 1 / Math.hypot(...q)
  return [q[0] * k, q[1] * k, q[2] * k, q[3] * k]
}

export function inverse(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]]
}

export function slerp(a: Quat, b: Quat, u: number): Quat {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
  const sign = dot < 0 ? -1 : 1
  const d = Math.abs(dot)
  let s = 1 - u, t = u
  if (1 - d > 1e-5) {
    const angle = Math.acos(d), sin = Math.sin(angle)
    s = Math.sin((1 - u) * angle) / sin
    t = Math.sin(u * angle) / sin
  }
  t *= sign
  return normal([a[0] * s + b[0] * t, a[1] * s + b[1] * t, a[2] * s + b[2] * t, a[3] * s + b[3] * t])
}

export function qLog(q: Quat): Vec {
  const len = Math.hypot(q[0], q[1], q[2])
  const sign = q[3] < 0 ? -1 : 1
  const t = sign * (len < 1e-8 ? 2 : 2 * Math.atan2(len, Math.abs(q[3])) / len)
  return [q[0] * t, q[1] * t, q[2] * t]
}

export function qExp(v: Vec): Quat {
  const angle = Math.hypot(...v)
  if (angle < 1e-8) return normal([v[0] * .5, v[1] * .5, v[2] * .5, 1])
  const s = Math.sin(angle * .5) / angle
  return [v[0] * s, v[1] * s, v[2] * s, Math.cos(angle * .5)]
}

export function angularVelocity(a: Quat, b: Quat, dt: number): Vec {
  return scale(qLog(mul(b, inverse(a))), 1 / dt)
}

export function fk(local: Pose, global: Pose, parents: number[], upto = parents.length) {
  for (let j = 0; j < upto; j++) {
    const parent = parents[j]
    if (parent < 0) {
      global.p[j] = local.p[j]
      global.q[j] = local.q[j]
    } else {
      global.p[j] = add(global.p[parent], rotate(global.q[parent], local.p[j]))
      global.q[j] = mul(global.q[parent], local.q[j])
    }
  }
}

const damping = (halfLife: number) => 2 * Math.LN2 / (halfLife + 1e-5)
const exp = (x: number) => 1 / (1 + x + .48 * x * x + .235 * x * x * x)

export function charSpring(vel: Vec, acc: Vec, goal: Vec, halfLife: number, dt: number): [Vec, Vec, Vec] {
  const y = damping(halfLife), e = exp(y * dt)
  const x = zero(), v = zero(), a = zero()
  for (let i = 0; i < 3; i++) {
    const j0 = vel[i] - goal[i]
    const j1 = acc[i] + j0 * y
    x[i] = e * (-j1 / (y * y) + (-j0 - j1 * dt) / y) + j1 / (y * y) + j0 / y + goal[i] * dt
    v[i] = e * (j0 + j1 * dt) + goal[i]
    a[i] = e * (acc[i] - j1 * y * dt)
  }
  return [x, v, a]
}

export function yawSpring(yaw: number, velocity: number, goal: number, halfLife: number, dt: number): [number, number] {
  const y = damping(halfLife), e = exp(y * dt), j0 = wrap(yaw - goal)
  const j1 = velocity + j0 * y
  return [goal + e * (j0 + j1 * dt), e * (velocity - j1 * y * dt)]
}

export function decay(offset: Vec, velocity: Vec, halfLife: number, dt: number): [Vec, Vec] {
  const y = damping(halfLife), e = exp(y * dt), j1 = add(velocity, scale(offset, y))
  return [scale(add(offset, scale(j1, dt)), e), scale(sub(velocity, scale(j1, y * dt)), e)]
}
