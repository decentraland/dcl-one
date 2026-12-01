export interface GroundMotion {
  vx: number
  vz: number
  ax: number
  az: number
  yaw: number
  yawRate: number
}

export interface MoveIntent {
  vx: number
  vz: number
}

export const RUN_SPEED = 4.2
export const WALK_SPEED = 1.35
export const HORIZONS = [0.2, 0.4, 2 / 3] as const
const VELOCITY_DAMPING = 5.4
const YAW_DAMPING = 7.0

export function wrapAngle(radians: number): number {
  return radians - 2 * Math.PI * Math.floor((radians + Math.PI) / (2 * Math.PI))
}

export function resetMotion(motion: GroundMotion, vx: number, vz: number, yaw: number): void {
  Object.assign(motion, { vx, vz, ax: 0, az: 0, yaw, yawRate: 0 })
}

export function heading(motion: GroundMotion, intent: MoveIntent): number {
  if (Math.hypot(intent.vx, intent.vz) < 0.01) return motion.yaw
  const turn = wrapAngle(Math.atan2(intent.vx, intent.vz) - motion.yaw)
  return motion.yaw + (Math.abs(turn + Math.PI) < 1e-5 ? Math.PI : turn)
}

// Critically damped velocity spring. Prediction uses the same closed-form step as movement.
// Reference: JLPM22/MotionMatching, SpringCharacterController and Spring.CharacterPositionUpdate.
export function advance(motion: GroundMotion, intent: MoveIntent, dt: number): void {
  const x = motion.vx - intent.vx
  const z = motion.vz - intent.vz
  const dx = motion.ax + VELOCITY_DAMPING * x
  const dz = motion.az + VELOCITY_DAMPING * z
  const decay = Math.exp(-VELOCITY_DAMPING * dt)
  motion.vx = intent.vx + (x + dx * dt) * decay
  motion.vz = intent.vz + (z + dz * dt) * decay
  motion.ax = (motion.ax - VELOCITY_DAMPING * dx * dt) * decay
  motion.az = (motion.az - VELOCITY_DAMPING * dz * dt) * decay

  const target = heading(motion, intent)
  const angle = motion.yaw - target
  const turn = motion.yawRate + YAW_DAMPING * angle
  const yawDecay = Math.exp(-YAW_DAMPING * dt)
  motion.yaw = wrapAngle(target + (angle + turn * dt) * yawDecay)
  motion.yawRate = (motion.yawRate - YAW_DAMPING * turn * dt) * yawDecay
}

export function project(motion: GroundMotion, intent: MoveIntent, out: Float32Array, offset: number): void {
  const x = motion.vx - intent.vx
  const z = motion.vz - intent.vz
  const dx = motion.ax + VELOCITY_DAMPING * x
  const dz = motion.az + VELOCITY_DAMPING * z
  const target = heading(motion, intent)
  const angle = motion.yaw - target
  const turn = motion.yawRate + YAW_DAMPING * angle
  const cos = Math.cos(motion.yaw)
  const sin = Math.sin(motion.yaw)
  for (const t of HORIZONS) {
    const decay = Math.exp(-VELOCITY_DAMPING * t)
    const integrate = (1 - decay - VELOCITY_DAMPING * t * decay) / (VELOCITY_DAMPING ** 2)
    const vx = intent.vx * t + x * (1 - decay) / VELOCITY_DAMPING + dx * integrate
    const vz = intent.vz * t + z * (1 - decay) / VELOCITY_DAMPING + dz * integrate
    const yawDelta = target + (angle + turn * t) * Math.exp(-YAW_DAMPING * t) - motion.yaw
    out[offset++] = cos * vx - sin * vz
    out[offset++] = sin * vx + cos * vz
    out[offset++] = Math.sin(yawDelta)
    out[offset++] = Math.cos(yawDelta)
  }
}
