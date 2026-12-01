import {angleDelta, trajectoryYaw} from './pose-history.ts'
import {gaspAimOffsetYaw} from './aim-offset.ts'
import type {GaspMovementDirection} from './ground-facing.ts'
import type {ChooserContext} from './pose-chooser.ts'
import type {PoseTransform} from './pose-query.ts'

export type GaspGroundAnimationState = 'Idle Transition' | 'Idle Loop' | 'Idle Break' |
  'Locomotion Transition' | 'Locomotion Loop'

export type GaspGroundAnimationInputs = {
  velocityX: number
  velocityZ: number
  gait: 0 | 1 | 2
  offsetRootYaw: number
  aimYaw?: number
  movementDirection?: GaspMovementDirection
  trajectoryAt: (time: number) => PoseTransform
  dt: number
}

export type GaspGroundAnimationFeatures = {
  moving: boolean
  speedCm: number
  gait: 0 | 1 | 2
  turnAngle: number
  futureYaw: number
  futureFacingDelta: number
  pivoting: boolean
  turnInPlace: boolean
  circling: boolean
  circlingTime: number
  currentAngularSpeed: number
  movementDirection: GaspMovementDirection
  previousDirection: GaspMovementDirection
  recentDirection: GaspMovementDirection
  aimOffsetYaw: number
}

export type GaspGroundPlayback = {
  loop: boolean
  phaseSeconds: number
  durationSeconds: number
  reselect: boolean
  preferLoop: boolean
  turnInPlaceSteering: number
  tags?: readonly string[]
}

const DEGREES = 180 / Math.PI

function trajectoryVelocity(sample: GaspGroundAnimationInputs['trajectoryAt'], start: number, end: number) {
  const a = sample(Math.fround(start)), b = sample(Math.fround(end))
  const dt = Math.fround(end) - Math.fround(start)
  return [(b[0] - a[0]) / dt, (b[1] - a[1]) / dt, (b[2] - a[2]) / dt]
}

function trajectoryDelta(sample: GaspGroundAnimationInputs['trajectoryAt'], start: number, end: number) {
  return angleDelta(trajectoryYaw(sample(Math.fround(end))), trajectoryYaw(sample(Math.fround(start))))
}

export function gaspGroundAnimationFeatures({velocityX, velocityZ, gait: inputGait, offsetRootYaw, aimYaw, movementDirection = 0,
  trajectoryAt, dt}: GaspGroundAnimationInputs, lastCirclingTime: number,
  previousVelocityX = velocityX, previousVelocityZ = velocityZ): GaspGroundAnimationFeatures {
  const speedCm = 100 * Math.hypot(velocityX, velocityZ)
  const moving = trajectoryVelocity(trajectoryAt, .9, 1).some(value => Math.abs(value) > 10)
  const future = trajectoryVelocity(trajectoryAt, .4, .5)
  const turnAngle = angleDelta(Math.atan2(future[1], future[0]), Math.atan2(previousVelocityX, previousVelocityZ)) * DEGREES
  const pastAngularSpeed = trajectoryDelta(trajectoryAt, -.4, -.3) * DEGREES / (Math.fround(-.3) - Math.fround(-.4))
  const currentAngularSpeed = trajectoryDelta(trajectoryAt, 0, .1) * DEGREES / Math.fround(.1)
  const circling = Math.abs(turnAngle) > 50 &&
    (pastAngularSpeed > 200 && currentAngularSpeed > 200 || pastAngularSpeed < -200 && currentAngularSpeed < -200)
  const circlingTime = circling ? lastCirclingTime + dt : 0
  const gait = inputGait === 2 && circling ? 1 : inputGait

  const yaw0 = trajectoryYaw(trajectoryAt(0))
  const yawNear = trajectoryYaw(trajectoryAt(.25))
  const yawMiddle = trajectoryYaw(trajectoryAt(.75))
  const futureYaw = trajectoryYaw(trajectoryAt(1.5))
  const futureFacingDelta =
    (angleDelta(yaw0, offsetRootYaw) + angleDelta(yawNear, yaw0) +
      angleDelta(yawMiddle, yawNear) + angleDelta(futureYaw, yawMiddle)) * DEGREES

  const pivotThreshold = gait === 2 ? 60 : 75
  const pivotMin = gait === 2 ? 200 : gait === 1 ? 175 : 50
  const pivotMax = gait === 2 ? 700 : 600
  const pivoting = moving && Math.abs(turnAngle) >= pivotThreshold && speedCm >= pivotMin && speedCm <= pivotMax
  const turnInPlace = !moving && Math.abs(futureFacingDelta) >= 50 && speedCm < 50
  const aimOffsetYaw = aimYaw === undefined ? 0 : gaspAimOffsetYaw(aimYaw, offsetRootYaw)
  return {moving, speedCm, gait, turnAngle, futureYaw, futureFacingDelta, pivoting, turnInPlace, circling,
    circlingTime, currentAngularSpeed, movementDirection, previousDirection: movementDirection, recentDirection: 0, aimOffsetYaw}
}

export function gaspGroundChooserContext(state: GaspGroundAnimationState, f: GaspGroundAnimationFeatures): ChooserContext {
  return {StateName: state, Stance: 0, Stance_LastFrame: 0, MovementMode_Recent: 0,
    MovementDirection: f.movementDirection, MovementDirection_LastFrame: f.previousDirection,
    MovementDirection_Recent: f.recentDirection, Gait: f.gait,
    Speed2D: f.speedCm, FutureFacingDelta: f.futureFacingDelta, IsPivoting: f.pivoting, ShouldTurnInPlace: f.turnInPlace,
    'AO.X': f.aimOffsetYaw}
}

export function createGaspGroundAnimationState() {
  let state: GaspGroundAnimationState | undefined
  let elapsed = 0, recentGait = 0, circlingTime = 0, lastFacingDelta = 0, transitionYaw = 0
  let previousVelocityX = 0, previousVelocityZ = 0
  let recentDirectionAge = .1
  let movementDirection: GaspMovementDirection = 0, lastDirection: GaspMovementDirection = 0
  let movementDirectionAge = .1

  function reset() {
    state = undefined
    elapsed = recentGait = circlingTime = lastFacingDelta = transitionYaw = 0
    previousVelocityX = previousVelocityZ = 0
    recentDirectionAge = .1
    movementDirection = lastDirection = 0
    movementDirectionAge = .1
  }

  function enter(next: GaspGroundAnimationState, yaw: number, timeInState=0) {
    state = next
    elapsed = Math.fround(timeInState)
    if (next === 'Locomotion Transition') transitionYaw = yaw
    return next
  }

  function step(input: GaspGroundAnimationInputs, player: GaspGroundPlayback | undefined) {
    const features = gaspGroundAnimationFeatures(input, circlingTime, previousVelocityX, previousVelocityZ)
    previousVelocityX = input.velocityX
    previousVelocityZ = input.velocityZ
    const {gait, moving, pivoting, circling, turnInPlace, futureYaw, futureFacingDelta} = features
    circlingTime = features.circlingTime
    const gaitChanged = gait !== recentGait
    const turningChanged = Math.abs(futureFacingDelta - lastFacingDelta) > 200
    const directionChanged = features.movementDirection !== movementDirection
    features.previousDirection = movementDirection
    if (directionChanged) {
      lastDirection = movementDirection
      movementDirection = features.movementDirection
      movementDirectionAge = 0
    } else movementDirectionAge = Math.fround(movementDirectionAge + input.dt)
    // The animation graph marks a wrapped facing swing as a recent backward direction.
    recentDirectionAge = turningChanged ? 0 : recentDirectionAge + input.dt
    // The .1 s MovementDirection history survives changes in RotationMode.
    features.recentDirection = recentDirectionAge < .1 ? 1 : movementDirectionAge < .1 ? lastDirection : movementDirection
    recentGait = gait
    lastFacingDelta = futureFacingDelta
    const closeToEnd = !!player && !player.loop && player.durationSeconds - player.phaseSeconds <= .75
    const activeLocomotion = state === 'Locomotion Transition' || state === 'Locomotion Loop'
    let next: GaspGroundAnimationState | undefined
    if (!state) next = moving ? 'Locomotion Transition' : 'Idle Loop'
    else if (activeLocomotion !== moving) next = moving ? 'Locomotion Transition' : 'Idle Transition'
    else if (activeLocomotion) {
      if (state === 'Locomotion Transition' && (player?.preferLoop ||
        features.circlingTime > .25)) next = 'Locomotion Loop'
      else if (player?.reselect || elapsed > 0 && (gaitChanged || directionChanged) ||
        pivoting && !circling && elapsed > (player?.loop ? 0 : .5) ||
        elapsed > 0 && elapsed < .5 && !player?.loop && !circling && Math.abs(angleDelta(futureYaw, transitionYaw)) * DEGREES > 60 ||
        elapsed > 0 && turningChanged) next = 'Locomotion Transition'
      else if (state === 'Locomotion Transition' && (!player || player.loop || elapsed > 0 && closeToEnd)) next = 'Locomotion Loop'
    } else {
      const needsTurn = turnInPlace && elapsed > 0 &&
        (player?.tags?.includes('Spin_L') && futureFacingDelta > 45 ||
          player?.tags?.includes('Spin_R') && futureFacingDelta < -45 ||
          (player?.turnInPlaceSteering ?? 0) < .1 && elapsed > .3)
      if (needsTurn) next = 'Idle Transition'
      else if (state === 'Idle Loop' && elapsed > 3) next = 'Idle Break'
      else if (state !== 'Idle Loop' && (!player || player.loop || elapsed > 0 && closeToEnd)) next = 'Idle Loop'
    }
    if (next) enter(next, futureYaw)
    if (state === 'Locomotion Transition') transitionYaw += angleDelta(futureYaw, transitionYaw) * Math.min(1, input.dt * 4)
    elapsed = Math.fround(elapsed + input.dt)
    return {state, next, features}
  }

  return {step, enter, reset}
}
