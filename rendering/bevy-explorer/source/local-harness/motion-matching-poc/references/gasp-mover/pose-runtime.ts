import type {GaspMoverAirState} from './air.ts'
import {createGaspAirPose} from './air-pose.ts'
import {createGaspMoverChooser, type ChooserSelection, type GaspMoverChooserData} from './pose-chooser.ts'
import {createGaspMoverPoseHistory, type GaspPoseSnapshot} from './pose-history.ts'
import type {PoseBank} from './pose-selection.ts'
import type {GaspMoverGroundCommand} from './ground.ts'
import {createGaspGroundAnimationState, gaspGroundChooserContext, type GaspGroundPlayback} from './pose-state.ts'

type TrajectoryDrive = Parameters<ReturnType<typeof createGaspMoverPoseHistory>['step']>[0] & {
  command: Pick<GaspMoverGroundCommand, 'gait' | 'movementDirection'>
}

export type GaspMoverPoseFrame = {
  dt: number
  offsetRootYaw: number
  aimYaw?: number
  meshHeightCm?: number
  playing?: GaspGroundPlayback
  air?: Readonly<GaspMoverAirState>
}

/** Drive once per Bevy scene tick, then feed the evaluated source pose back through recordPose. */
export function createGaspMoverPoseRuntime(data: GaspMoverChooserData, banks: readonly PoseBank[], random: () => number,
  airSettings?: {heavyLandingSpeedCm?: number}) {
  const chooser = createGaspMoverChooser(data, banks)
  const history = createGaspMoverPoseHistory(banks)
  const stateMachine = createGaspGroundAnimationState()
  const airStateMachine = airSettings && createGaspAirPose(airSettings.heavyLandingSpeedCm)
  let verticalSpeedCm = 0

  function reset() {
    history.reset()
    stateMachine.reset()
    airStateMachine?.reset()
    verticalSpeedCm = 0
  }

  function step(drive: TrajectoryDrive, {dt, offsetRootYaw, aimYaw, meshHeightCm, playing, air}: GaspMoverPoseFrame) {
    history.step(drive, dt, meshHeightCm, air?.vy)
    const {gait, movementDirection} = drive.command
    const state = stateMachine.step({velocityX: drive.state.vx, velocityZ: drive.state.vz,
      gait, movementDirection, offsetRootYaw, aimYaw, trajectoryAt: history.sample, dt}, playing)
    let selection: ChooserSelection | undefined
    const flight = air && airStateMachine?.step(air, dt, state.features, playing, verticalSpeedCm, movementDirection)
    verticalSpeedCm = (air?.vy ?? 0) * 100
    if (flight?.state) {
      let stateName = flight.state
      if (flight.next) {
        const pose = history.frame()
        selection = chooser.choose({...pose, context: flight.context, random})
        if (!selection && flight.next === 'In Air Transition') {
          stateName = airStateMachine!.enter('In Air Loop')
          selection = chooser.choose({...pose, context: {...flight.context, StateName: stateName}, random})
        } else if (selection && flight.next === 'In Air Transition') {
          selection.settings.forceBlend = true
        }
      }
      return {state: stateName, features: state.features, selection}
    }
    let stateName = state.state
    let next = state.next
    if (flight?.landing) {
      next = state.features.moving ? 'Locomotion Transition' : 'Idle Transition'
      stateName = stateMachine.enter(next, state.features.futureYaw, dt)
    }
    if (next) {
      const pose = history.frame()
      selection = chooser.choose({...pose, context: {...gaspGroundChooserContext(next, state.features), ...flight?.context}, random})
      // The state-entry Blueprint forces a new Blend Stack player for single
      // shots, including a second turn that chooses the currently playing clip.
      if (selection && (flight?.landing || !selection.loop)) selection.settings.forceBlend = true
      if (!selection && (next === 'Idle Transition' || next === 'Locomotion Transition' || next === 'Idle Break')) {
        const loopState = next === 'Locomotion Transition' ? 'Locomotion Loop' : 'Idle Loop'
        stateName = stateMachine.enter(loopState, state.features.futureYaw)
        selection = chooser.choose({...pose, context: gaspGroundChooserContext(loopState, state.features), random})
      }
    }
    return {state: stateName, features: state.features, selection}
  }

  function recordPose(pose: GaspPoseSnapshot, dt: number) {
    history.recordPose(pose, dt)
  }

  return {reset, step, recordPose, queryFrame:history.frame, trajectory: history.trajectory}
}
