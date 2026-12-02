import { advance, wrapAngle, type FlowTiming, type Intent, type Motion } from './controller.ts'

// Keep the initial 180° trial between the measured Quick and Brake
// overshoot distances. The 60 Hz fractions also give the clip author
// unambiguous brake, plant and push boundaries.
export const dclJogPivotTiming = {
  brake: 5 / 60,
  plant: 4 / 60,
  push: 12 / 60,
  yawStart: 0,
  yawEnd: 16 / 60,
  minSpeed: 3,
} satisfies FlowTiming

export interface PivotRelease { x: number; z: number; elapsed: number }

export function advanceDclJogPivot(
  motion: Motion, intent: Intent, dt: number, reverseSide: -1 | 1, actual?: { x: number; z: number },
  released?: PivotRelease,
): void {
  if (intent.speed > 0 && motion.flow) {
    const heading = Math.atan2(intent.x, intent.z)
    if (Math.abs(wrapAngle(heading - motion.flow.target)) > 0.5) motion.flow = undefined
  }
  if (!motion.flow && released) {
    const incoming = Math.hypot(released.x, released.z)
    if (incoming >= dclJogPivotTiming.minSpeed) {
      const fromX = released.x / incoming
      const fromZ = released.z / incoming
      const carriedSpeed = (actual?.x ?? motion.vx) * fromX + (actual?.z ?? motion.vz) * fromZ
      const target = Math.atan2(intent.x, intent.z)
      let delta = wrapAngle(target - motion.yaw)
      if (Math.abs(delta) > Math.PI - .12 && Math.sign(delta) !== reverseSide) delta += 2 * Math.PI * reverseSide
      // The released input already spent some of the braking distance. Use the actual residual speed.
      const brake = Math.max(dt, dclJogPivotTiming.brake - released.elapsed)
      motion.flow = { time: 0, speed: Math.max(0, carriedSpeed), fromX, fromZ, yaw: motion.yaw, delta, target,
        timing: { ...dclJogPivotTiming, brake } }
    }
  }
  advance(motion, intent, dt, reverseSide, 'flow', dclJogPivotTiming, actual)
}
