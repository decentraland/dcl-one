export const WALK_SPEED = 1.5
export const JOG_SPEED = 8
export const SPRINT_SPEED = 10

export interface Motion {
  speed: number
  directionX: number
  directionZ: number
  vx: number
  vz: number
  yaw: number
  reversal?: 'brake' | 'push'
  flow?: FlowTurn
}

export interface Intent { x: number; z: number; speed: number }
export type ReversalMode = 'flow' | 'brake' | 'quick'
export interface FlowTiming { brake: number; plant: number; push: number; yawStart: number; yawEnd: number; minSpeed: number }

interface FlowTurn {
  time: number
  speed: number
  fromX: number
  fromZ: number
  yaw: number
  delta: number
  target: number
  timing: FlowTiming
}

interface GroundVelocity { x: number; z: number }

export function wrapAngle(angle: number): number {
  return angle - 2 * Math.PI * Math.floor((angle + Math.PI) / (2 * Math.PI))
}

function towards(value: number, target: number, step: number): number {
  return value + Math.sign(target - value) * Math.min(Math.abs(target - value), step)
}

function smooth(t: number): number {
  t = Math.max(0, Math.min(1, t))
  return t * t * (3 - 2 * t)
}

function advanceFlow(motion: Motion, intent: Intent, dt: number, reverseSide: -1 | 1, timing: FlowTiming,
  actual: GroundVelocity | undefined): boolean {
  if (intent.speed === 0) {
    motion.flow = undefined
    return false
  }
  let flow = motion.flow
  const target = Math.atan2(intent.x, intent.z)
  if (flow && Math.abs(wrapAngle(target - flow.target)) > .5) {
    motion.flow = undefined
    return false
  }
  if (!flow) {
    const vx = actual?.x ?? motion.vx
    const vz = actual?.z ?? motion.vz
    const speed = Math.hypot(vx, vz)
    if (speed < timing.minSpeed || (vx * intent.x + vz * intent.z) / speed > -.8) return false
    let delta = wrapAngle(target - motion.yaw)
    if (Math.abs(delta) > Math.PI - .12 && Math.sign(delta) !== reverseSide) delta += 2 * Math.PI * reverseSide
    flow = motion.flow = { time: 0, speed, fromX: vx / speed, fromZ: vz / speed, yaw: motion.yaw, delta, target, timing }
  }
  const profile = flow.timing
  flow.time += dt
  const driveStart = profile.brake + profile.plant
  const braking = flow.time < driveStart
  motion.directionX = braking ? flow.fromX : intent.x
  motion.directionZ = braking ? flow.fromZ : intent.z
  motion.speed = braking ? flow.speed * (1 - smooth(flow.time / profile.brake)) : intent.speed * smooth((flow.time - driveStart) / profile.push)
  motion.yaw = wrapAngle(flow.yaw + flow.delta * smooth((flow.time - profile.yawStart) / (profile.yawEnd - profile.yawStart)))
  motion.vx = motion.directionX * motion.speed
  motion.vz = motion.directionZ * motion.speed
  if (flow.time >= driveStart + profile.push) motion.flow = undefined
  return true
}

export function advance(motion: Motion, intent: Intent, dt: number, reverseSide: -1 | 1, mode: ReversalMode, timing: FlowTiming,
  actual?: GroundVelocity): void {
  if (mode === 'flow') {
    motion.reversal = undefined
    if (advanceFlow(motion, intent, dt, reverseSide, timing, actual)) return
  } else {
    motion.flow = undefined
  }
  const inertia = mode === 'brake'
  const moving = intent.speed > 0
  if (!inertia || !moving) motion.reversal = undefined
  const directionLength = Math.hypot(motion.directionX, motion.directionZ)
  const opposed = (motion.directionX * intent.x + motion.directionZ * intent.z) / Math.max(.01, directionLength)
  if (motion.reversal === 'brake' && opposed > -.55) motion.reversal = undefined
  if (inertia && moving && motion.reversal !== 'brake' && opposed < -.8 && motion.speed * directionLength > 2.4) {
    // Keep the incoming course and actual speed until the character has braked.
    motion.speed *= directionLength
    motion.directionX /= directionLength
    motion.directionZ /= directionLength
    motion.reversal = 'brake'
  }
  const braking = motion.reversal === 'brake'
  let remaining = dt
  if (braking) {
    const used = Math.min(remaining, motion.speed / 74)
    motion.speed = Math.max(0, motion.speed - used * 74)
    remaining -= used
    if (motion.speed < 1e-5) {
      motion.speed = 0
      motion.directionX = intent.x
      motion.directionZ = intent.z
      motion.reversal = 'push'
    }
  }
  if (moving) {
    if (!braking) {
      if (motion.speed < 0.1) {
        motion.directionX = intent.x
        motion.directionZ = intent.z
      } else {
        const change = 1 - Math.exp(-27 * dt)
        motion.directionX += (intent.x - motion.directionX) * change
        motion.directionZ += (intent.z - motion.directionZ) * change
      }
    }
    let turn = wrapAngle(Math.atan2(intent.x, intent.z) - motion.yaw)
    if (Math.abs(Math.abs(turn) - Math.PI) < 1e-5) turn = reverseSide * Math.PI
    const turningThroughReversal = braking || motion.reversal === 'push'
    const ease = 1 - Math.exp(-(turningThroughReversal ? 13 : 17) * dt)
    const maxTurn = (turningThroughReversal ? 15 : 20) * dt
    motion.yaw = wrapAngle(motion.yaw + Math.sign(turn) * Math.min(Math.abs(turn) * ease, maxTurn))
  }
  if (motion.reversal !== 'brake') {
    const accel = motion.reversal === 'push' ? 54 : 29
    motion.speed = towards(motion.speed, intent.speed, (intent.speed > motion.speed ? accel : 105) * remaining)
    if (motion.speed === intent.speed) motion.reversal = undefined
  }
  motion.vx = motion.directionX * motion.speed
  motion.vz = motion.directionZ * motion.speed
}
