import {createGaspMoverChooser, type ChooserSelection, type GaspMoverChooserData} from './pose-chooser.ts'
import {createGaspMoverPoseHistory, type GaspPoseSnapshot} from './pose-history.ts'
import type {PoseBank} from './pose-selection.ts'
import {createGaspGroundAnimationState, gaspGroundChooserContext, type GaspGroundPlayback} from './pose-state.ts'

type TrajectoryDrive = Parameters<ReturnType<typeof createGaspMoverPoseHistory>['step']>[0] & {
  command: {gait: 0 | 1 | 2}
}

export type GaspMoverPoseFrame = {
  dt: number
  offsetRootYaw: number
  meshHeightCm?: number
  playing?: GaspGroundPlayback
}

/** Drive once per Bevy scene tick, then feed the evaluated source pose back through recordPose. */
export function createGaspMoverPoseRuntime(data: GaspMoverChooserData, banks: readonly PoseBank[], random: () => number) {
  const chooser = createGaspMoverChooser(data, banks)
  const history = createGaspMoverPoseHistory(banks)
  const stateMachine = createGaspGroundAnimationState()

  function reset() {
    history.reset()
    stateMachine.reset()
  }

  function step(drive: TrajectoryDrive, {dt, offsetRootYaw, meshHeightCm, playing}: GaspMoverPoseFrame) {
    history.step(drive, dt, meshHeightCm)
    const state = stateMachine.step({velocityX: drive.state.vx, velocityZ: drive.state.vz,
      gait: drive.command.gait, offsetRootYaw, trajectoryAt: history.sample, dt}, playing)
    let selection: ChooserSelection | undefined
    let stateName = state.state
    if (state.next) {
      const pose = history.frame()
      selection = chooser.choose({...pose, context: gaspGroundChooserContext(state.next, state.features), random})
      if (!selection && (state.next === 'Idle Transition' || state.next === 'Locomotion Transition' || state.next === 'Idle Break')) {
        const loopState = state.next === 'Locomotion Transition' ? 'Locomotion Loop' : 'Idle Loop'
        stateName = stateMachine.enter(loopState, state.features.futureYaw)
        selection = chooser.choose({...pose, context: gaspGroundChooserContext(loopState, state.features), random})
      }
    }
    return {state: stateName, features: state.features, selection}
  }

  function recordPose(pose: GaspPoseSnapshot, dt: number) {
    history.recordPose(pose, dt)
  }

  return {reset, step, recordPose, trajectory: history.trajectory}
}
