import type {GaspMoverAirState} from './air.ts'
import type {ChooserContext} from './pose-chooser.ts'
import type {GaspGroundAnimationFeatures, GaspGroundPlayback} from './pose-state.ts'

export type GaspAirPoseState = 'In Air Transition' | 'In Air Loop'
type AirDecision = {
  state?: GaspAirPoseState
  next?: GaspAirPoseState
  landing: boolean
  context: ChooserContext
}

// Authored limits in the Mover animation Blueprint's Update States and State Controller.
const modeRecencySeconds = .2
const transitionTimeRemaining = .75
const inAirMovementMode = 1

export function createGaspAirPose(heavyLandingSpeedCm?: number) {
  let state: GaspAirPoseState | undefined
  let airborne = false
  let appliedStateSeconds = 0
  let groundedSeconds = modeRecencySeconds
  let movementDirection = 0

  function reset() {
    state = undefined
    airborne = false
    appliedStateSeconds = 0
    groundedSeconds = modeRecencySeconds
    movementDirection = 0
  }

  function step(air: Readonly<GaspMoverAirState>, dt: number, features: GaspGroundAnimationFeatures,
    playing: GaspGroundPlayback | undefined, previousVerticalSpeedCm: number, direction = 0): AirDecision {
    const changed = airborne !== air.airborne
    const previousDirection = movementDirection
    const previousMode = airborne ? inAirMovementMode : 0
    airborne = air.airborne
    movementDirection = direction
    if (!airborne) {
      state = undefined
      groundedSeconds = changed ? 0 : groundedSeconds + dt
      return {landing: air.landed, context: {
        MovementMode_Recent: groundedSeconds < modeRecencySeconds ? inAirMovementMode : 0,
        MovementMode_LastFrame: previousMode,
        MovementDirection: direction,
        JustLanded_Heavy: air.landed && heavyLandingSpeedCm !== undefined &&
          previousVerticalSpeedCm <= heavyLandingSpeedCm,
        JustTraversed: false,
        'Velocity.Z': 0,
      }}
    }

    let next: GaspAirPoseState | undefined
    if (changed || (direction !== previousDirection && appliedStateSeconds > 0)) next = 'In Air Transition'
    else if (state === 'In Air Transition' && (!playing || playing.loop ||
      appliedStateSeconds > 0 && playing.durationSeconds - playing.phaseSeconds <= transitionTimeRemaining)) next = 'In Air Loop'
    if (next) enter(next)
    appliedStateSeconds += dt
    return {state, next, landing: false, context: {
      StateName: state ?? 'In Air Loop',
      Speed2D: features.speedCm,
      MovementDirection: direction,
      MovementMode_Recent: air.elapsed >= modeRecencySeconds ? inAirMovementMode : 0,
      MovementMode_LastFrame: previousMode,
      'Velocity.Z': air.vy * 100,
    }}
  }

  function enter(next: GaspAirPoseState) {
    state = next
    appliedStateSeconds = 0
    return next
  }

  return {step, enter, reset}
}
