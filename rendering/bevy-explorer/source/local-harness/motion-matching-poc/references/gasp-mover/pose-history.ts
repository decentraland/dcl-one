import {createRecordedCurveSampler, createRecordedWorldBones, sampleMoverTrajectory,
  type PoseQueryFrame, type PoseTransform, type RecordedPoseHistory, type TrajectorySample} from './pose-query.ts'
import type {PoseBank} from './pose-selection.ts'

type TrajectoryDrive = {
  state: {x: number, z: number, vx: number, vz: number, yaw: number, angularVelocity: number}
  predictTrajectory: (result: Float64Array, count: number, secondsPerSample: number, heights?: Float64Array) => Float64Array
}

export type GaspPoseSnapshot = {
  /** Current evaluated skeletal component transforms in UE coordinates and centimetres. */
  bone: (name: string) => PoseTransform
  curve: (name: string) => number
}

type MutableTransform = [number, number, number, number, number, number, number]
type MutableTrajectorySample = [...MutableTransform, number]

const HISTORY_COUNT = 15
const PREDICTION_COUNT = 15
const HISTORY_INTERVAL = Math.fround(.033)
const PREDICTION_INTERVAL = Math.fround(.1)
const ROLE = 'None'

function blankSample(): MutableTrajectorySample {
  return [0, 0, 0, 0, 0, 0, 1, 0]
}

function setYaw(sample: MutableTrajectorySample, yaw: number) {
  sample[5] = Math.sin(yaw / 2)
  sample[6] = Math.cos(yaw / 2)
}

export function trajectoryYaw(sample: PoseTransform | TrajectorySample) {
  return Math.atan2(2 * (sample[6] * sample[5] + sample[3] * sample[4]),
    1 - 2 * (sample[4] ** 2 + sample[5] ** 2))
}

export function angleDelta(a: number, b: number) {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b))
}

function copyTransform(target: MutableTrajectorySample, source: TrajectorySample) {
  for (let i = 0; i < 7; i++) target[i] = source[i]
}

export function createGaspMoverPoseHistory(banks: readonly PoseBank[]) {
  const boneIndex: Record<string, number> = {root: 0}
  const curves = new Set<string>()
  for (const {index} of banks) {
    for (const channel of index.channels) {
      if (channel.role !== undefined && channel.role !== ROLE || channel.originRole !== undefined && channel.originRole !== ROLE) {
        throw new Error('Unsupported GASP Mover PoseSearch role')
      }
      if (channel.bone && (channel.boneIndex ?? -1) >= 0) boneIndex[channel.bone] = channel.boneIndex!
      if (channel.originBone && (channel.originBoneIndex ?? -1) >= 0) boneIndex[channel.originBone] = channel.originBoneIndex!
      if (channel.curve) curves.add(channel.curve)
    }
  }
  const bones = Object.keys(boneIndex)
  const curveNames = [...curves]
  const trajectory = Array.from({length: HISTORY_COUNT + 1 + PREDICTION_COUNT}, blankSample)
  const rawPrediction = new Float64Array(3 * (PREDICTION_COUNT + 1))
  const capsuleHeights = new Float64Array(PREDICTION_COUNT + 1)
  const histories = {[ROLE]: {trajectory, samples: [], boneMap: bones.map((name, i) => [boneIndex[name], i]),
    curves: curveNames} as RecordedPoseHistory}
  const poseHistory = histories[ROLE]
  const poseBuffers = Array.from({length: 2}, () => ({
    time: 0,
    bones: bones.map((): MutableTransform => [0, 0, 0, 0, 0, 0, 1]),
    curves: curveNames.map(() => 0)
  }))
  let poseBufferIndex = 0
  let started = false

  function reset() {
    started = false
    poseBufferIndex = 0
    poseHistory.samples.length = 0
  }

  function step(drive: TrajectoryDrive, dt: number, meshHeightCm = 0, capsuleVelocityY?: number) {
    const current = trajectory[HISTORY_COUNT]
    dt = Math.fround(dt)
    const {state} = drive
    const x = state.z * 100, y = state.x * 100
    const yaw = state.yaw - Math.PI / 2
    if (!started) {
      started = true
      for (let i = 0; i <= HISTORY_COUNT; i++) {
        const sample = trajectory[i]
        sample[0] = x
        sample[1] = y
        sample[2] = meshHeightCm
        setYaw(sample, yaw)
        sample[7] = Math.fround(HISTORY_INTERVAL * (i - HISTORY_COUNT - 1))
      }
      current[7] = dt
    }
    const deltaX = x - current[0] - state.vz * 100 * dt
    const deltaY = y - current[1] - state.vx * 100 * dt
    const deltaZ = meshHeightCm - current[2] - (capsuleVelocityY ?? 0) * 100 * dt
    const groundAngle = angleDelta(yaw, trajectoryYaw(current)) - state.angularVelocity * dt
    const sin = Math.sin(groundAngle), cos = Math.cos(groundAngle)
    const shiftTime = current[7]
    const record = Math.abs(trajectory[HISTORY_COUNT - 1][7]) >= HISTORY_INTERVAL
    for (let i = 0; i < HISTORY_COUNT; i++) {
      const sample = trajectory[i]
      if (record) {
        const next = trajectory[i + 1]
        copyTransform(sample, next)
        sample[7] = i === HISTORY_COUNT - 1 ? 0 : Math.fround(next[7] - shiftTime)
      } else {
        sample[7] = Math.fround(sample[7] - shiftTime)
      }
      const translatedX = sample[0] + deltaX - x, translatedY = sample[1] + deltaY - y
      sample[0] = x + translatedX * cos - translatedY * sin
      sample[1] = y + translatedX * sin + translatedY * cos
      sample[2] += deltaZ
      setYaw(sample, trajectoryYaw(sample) + groundAngle)
    }
    const heights = capsuleVelocityY === undefined ? undefined : capsuleHeights
    drive.predictTrajectory(rawPrediction, PREDICTION_COUNT, PREDICTION_INTERVAL, heights)
    let time = dt
    for (let i = 0; i <= PREDICTION_COUNT; i++) {
      const sample = trajectory[i + HISTORY_COUNT]
      sample[0] = rawPrediction[3 * i + 1] * 100
      sample[1] = rawPrediction[3 * i] * 100
      sample[2] = meshHeightCm + (heights ? (heights[i] - heights[0]) * 100 : 0)
      setYaw(sample, rawPrediction[3 * i + 2] - Math.PI / 2)
      sample[7] = time
      time = Math.fround(time + PREDICTION_INTERVAL)
    }
  }

  function recordPose(pose: GaspPoseSnapshot, dt: number) {
    const current = poseBuffers[poseBufferIndex]
    copyPose(current, pose)
    poseBufferIndex = 1 - poseBufferIndex
    if (poseHistory.samples.length) {
      poseHistory.samples[0] = poseHistory.samples[poseHistory.samples.length - 1]
      poseHistory.samples[0].time = -Math.fround(dt)
    }
    poseHistory.samples[poseHistory.samples.length ? 1 : 0] = current
  }

  function copyPose(target: typeof poseBuffers[number], pose: GaspPoseSnapshot) {
    target.time = 0
    for (const [i, name] of bones.entries()) {
      const joint = pose.bone(name)
      const result = target.bones[i]
      for (let k = 0; k < 7; k++) result[k] = joint[k]
    }
    for (const [i, name] of curveNames.entries()) target.curves[i] = pose.curve(name)
  }

  function frame(): PoseQueryFrame {
    return {worldBone: createRecordedWorldBones(histories, {[ROLE]: boneIndex}),
      curveAt: createRecordedCurveSampler(histories)}
  }

  return {reset, step, recordPose, frame, trajectory, sample: (time: number) => sampleMoverTrajectory(trajectory, time)}
}
