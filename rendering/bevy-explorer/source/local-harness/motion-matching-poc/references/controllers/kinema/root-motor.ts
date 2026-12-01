import type { GroundInput, GroundState } from '../contract.ts'

// LocomotionInputProvider settings in the stock KinemaTestScene.
export const kinemaInputHz = 60
const maxSpeed = 3
const inputSharpness = 12
const stickDeadzone = 0.2
const f = Math.fround
const radians = Math.PI / 180
const stepTime = f(1 / kinemaInputHz)
const magnitude = (x: number, z: number) => f(Math.sqrt(f(f(x * x) + f(z * z))))

/**
 * Port of the stock intent provider. The native CharacterMotor moves with
 * Animator.deltaPosition, so this vector is only input to its matcher.
 */
export function createKinemaIntent() {
  const velocity = { vx: 0, vz: 0 }

  function reset() {
    velocity.vx = 0
    velocity.vz = 0
  }

  function step(input: Readonly<GroundInput>, dt = stepTime): Readonly<typeof velocity> {
    // The sample binds neither a separate walk command nor sprint.
    let right = f(input.right)
    let forward = f(input.forward)
    const length = magnitude(right, forward)
    if (length < f(stickDeadzone)) {
      right = forward = 0
    } else if (length > 1) {
      // The input action's default keyboard composite normalizes diagonals.
      right = f(right / length)
      forward = f(forward / length)
    }

    const halfYaw = f(f(f(input.cameraYaw) * radians) * 0.5)
    let y = f(Math.sin(halfYaw))
    let w = f(Math.cos(halfYaw))
    const quaternionLength = magnitude(y, w)
    y = f(y / quaternionLength)
    w = f(w / quaternionLength)
    let sin = f(f(y + y) * w)
    let cos = f(1 - f(f(y + y) * y))
    const cameraScale = f(1 / magnitude(sin, cos))
    sin = f(sin * cameraScale)
    cos = f(cos * cameraScale)

    let targetX = f(f(right * cos) + f(forward * sin))
    let targetZ = f(f(forward * cos) - f(right * sin))
    const targetLength = magnitude(targetX, targetZ)
    if (targetLength > 1) {
      const directionScale = f(1 / targetLength)
      targetX = f(targetX * directionScale)
      targetZ = f(targetZ * directionScale)
    }
    const blend = f(1 - f(Math.exp(f(-inputSharpness * dt))))
    velocity.vx = f(velocity.vx + f(f(f(maxSpeed * targetX) - velocity.vx) * blend))
    velocity.vz = f(velocity.vz + f(f(f(maxSpeed * targetZ) - velocity.vz) * blend))
    return velocity
  }

  return { reset, step }
}

export interface KinemaRootDelta {
  // Unity's Animator reports horizontal displacement in world-space metres.
  x: number
  z: number
  // Root-motion yaw change in degrees.
  yaw: number
}

/**
 * Flat-ground subset of CharacterMotor.OnAnimatorMove. The controller
 * supplies the facing before root motion, and the matcher and clip clock
 * supply the root delta.
 */
export function createKinemaGroundMotor() {
  const state: GroundState = { x: 0, z: 0, vx: 0, vz: 0, yaw: 0 }

  function reset(yaw: number): Readonly<GroundState> {
    state.x = 0
    state.z = 0
    state.vx = 0
    state.vz = 0
    state.yaw = yaw
    return state
  }

  function step(facingYaw: number, delta: Readonly<KinemaRootDelta>): Readonly<GroundState> {
    state.yaw = (((facingYaw + delta.yaw) % 360) + 540) % 360 - 180
    state.x += delta.x
    state.z += delta.z
    state.vx = delta.x * kinemaInputHz
    state.vz = delta.z * kinemaInputHz
    return state
  }

  return { reset, step }
}
