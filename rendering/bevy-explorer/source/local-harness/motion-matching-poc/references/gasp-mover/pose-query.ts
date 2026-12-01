export type PoseVector = readonly [number, number, number]
export type PoseQuaternion = readonly [number, number, number, number]
export type PoseTransform = readonly [number, number, number, number, number, number, number]
export type TrajectorySample = readonly [...PoseTransform, number]

export type PoseChannel = {
  type: string
  offset: number
  size: number
  bone?: string
  originBone?: string
  boneIndex?: number
  originBoneIndex?: number
  role?: string
  originRole?: string
  sampleTime?: number
  originTime?: number
  samplingAttribute?: number
  components?: 'None' | 'StripXY' | 'StripZ'
  pose?: 'UseCharacterPose' | 'UseContinuingPose'
  defaultBoneIsRoot?: boolean
  normalize?: boolean
  characterSpace?: boolean
  axis?: number
  blueprintOverride?: boolean
  curve?: string
}

export type PoseQueryFrame = {
  worldBone: (role: string, bone: string, time: number) => PoseTransform
  curveAt?: (role: string, curve: string, time: number) => number
}

export type RecordedPoseHistory = {
  trajectory: TrajectorySample[]
  samples: {time: number, bones: PoseTransform[], curves?: number[]}[]
  boneMap: [number, number][]
  curves?: string[]
}

const POSITION = 'PoseSearchFeatureChannel_Position'
const VELOCITY = 'PoseSearchFeatureChannel_Velocity'
const HEADING = 'PoseSearchFeatureChannel_Heading'
const CURVE = 'PoseSearchFeatureChannel_Curve'
const PADDING = 'PoseSearchFeatureChannel_Padding'
const PERMUTATION = 'PoseSearchFeatureChannel_PermutationTime'
const FINITE_DELTA = Math.fround(1 / 60)
const ROOT = 'root'
const TRAJECTORY = '$trajectory'
const IDENTITY: PoseTransform = [0, 0, 0, 0, 0, 0, 1]

/** Search channels use UE centimetres, +X forward, +Y right and +Z up. */
export function createPoseQuery(cardinality: number, channels: readonly PoseChannel[]) {
  const allowed = new Set([POSITION, VELOCITY, HEADING, CURVE, PADDING, PERMUTATION])
  const output = new Float32Array(cardinality)
  let end = 0
  for (const channel of channels) {
    if (channel.offset !== end || channel.size < 1 || channel.blueprintOverride || !allowed.has(channel.type)) {
      throw new Error('Unsupported GASP Mover PoseSearch channel ' + channel.type)
    }
    end += channel.size
  }
  if (end !== cardinality) throw new Error('Unexpected GASP Mover schema cardinality')

  return ({worldBone, curveAt}: PoseQueryFrame) => {
    output.fill(0)
    for (const channel of channels) {
      const {type, offset, size, components, role = 'Default', originRole = 'Default',
        normalize, axis = 0, characterSpace, defaultBoneIsRoot = true} = channel
      if (type === PADDING || type === PERMUTATION) continue
      if (type === CURVE) {
        if (!curveAt || !channel.curve) throw new Error('Missing GASP Mover pose curve ' + channel.curve)
        output[offset] = curveAt(role, channel.curve, channel.sampleTime ?? 0)
        continue
      }

      const fallback = defaultBoneIsRoot ? ROOT : TRAJECTORY
      const bone = channel.bone && channel.bone !== 'None' ? channel.bone : fallback
      const origin = channel.originBone && channel.originBone !== 'None' ? channel.originBone : fallback
      const sampleTime = channel.sampleTime ?? 0
      const originTime = channel.originTime ?? 0
      let vector: PoseVector
      if (type === HEADING) {
        const reference = worldBone(originRole, origin, originTime)
        const sample = worldBone(role, bone, sampleTime)
        const rotation = multiplyQuat(inverseQuat(quat(reference)), quat(sample))
        vector = rotate(rotation, [axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0])
        vector = components === 'StripXY' ? [0, 0, vector[2]] : components === 'StripZ' ? [vector[0], vector[1], 0] : vector
        vector = normalizeVector(vector)
      } else {
        const samplePosition = (sampleAt: number, originAt: number) => {
          const sample = worldBone(role, bone, sampleAt)
          const root = worldBone(originRole, ROOT, originAt)
          const reference = origin === ROOT ? root : worldBone(originRole, origin, originAt)
          return rotate(inverseQuat(quat(root)), [sample[0] - reference[0], sample[1] - reference[1], sample[2] - reference[2]])
        }
        vector = samplePosition(sampleTime, originTime)
        if (type === VELOCITY) {
          const previous = samplePosition(Math.fround(sampleTime - FINITE_DELTA),
            characterSpace ? Math.fround(originTime - FINITE_DELTA) : originTime)
          vector = [(vector[0] - previous[0]) / FINITE_DELTA, (vector[1] - previous[1]) / FINITE_DELTA,
            (vector[2] - previous[2]) / FINITE_DELTA]
        }
        if (normalize && Math.hypot(...vector) > 1) vector = normalizeVector(vector)
      }

      if (components === 'StripXY') output[offset] = vector[2]
      else if (components === 'StripZ') {
        output[offset] = vector[0]
        output[offset + 1] = vector[1]
      } else output.set(vector, offset)
    }
    return output
  }
}

export function createRecordedWorldBones(histories: Readonly<Record<string, RecordedPoseHistory>>,
  boneIndices: Readonly<Record<string, Readonly<Record<string, number>>>>): PoseQueryFrame['worldBone'] {
  const boneMaps = new Map(Object.entries(histories).map(([role, history]) => [role, new Map(history.boneMap)]))
  const cache = new Map<string, PoseTransform>()
  return (role, bone, time) => {
    const key = role + '|' + bone + '|' + time
    const cached = cache.get(key)
    if (cached) return cached
    const history = histories[role]
    if (!history) throw new Error('GASP Mover missing pose history for ' + role)
    const map = boneMaps.get(role)!
    const trajectory = sampleMoverTrajectory(history.trajectory, time)
    let result = trajectory
    if (bone !== TRAJECTORY) {
      const index = bone === ROOT ? 0 : boneIndices[role]?.[bone]
      const transformIndex = index === undefined ? undefined : (map.size === 0 ? index : map.get(index))
      const component = sampleTransform(history.samples, time, sample => sample.time,
        sample => (transformIndex === undefined ? undefined : sample.bones[transformIndex]) ?? IDENTITY)
      result = compose(trajectory, component)
    }
    cache.set(key, result)
    return result
  }
}

export function sampleMoverTrajectory(samples: readonly TrajectorySample[], time: number) {
  return sampleTransform(samples, time, sample => sample[7], sample => sample.slice(0, 7) as unknown as PoseTransform)
}

export function createRecordedCurveSampler(histories: Readonly<Record<string, RecordedPoseHistory>>) {
  return (role: string, curve: string, time: number) => {
    const history = histories[role]
    const index = history.curves?.indexOf(curve) ?? -1
    const samples = history.samples
    if (index < 0 || !samples.length) return 0
    const end = samples.findIndex(sample => sample.time >= time)
    if (end === -1) return samples[samples.length - 1].curves?.[index] ?? 0
    const b = samples[end], a = samples[Math.max(0, end - 1)]
    const elapsed = b.time - a.time
    const weight = elapsed > 1e-8 ? (time - a.time) / elapsed : 0
    return (a.curves?.[index] ?? 0) * (1 - weight) + (b.curves?.[index] ?? 0) * weight
  }
}

function sampleTransform<T>(samples: readonly T[], time: number, sampleTime: (sample: T) => number,
  transform: (sample: T) => PoseTransform): PoseTransform {
  if (!samples.length) return IDENTITY
  if (samples.length === 1 || time <= sampleTime(samples[0])) return transform(samples[0])
  let end = 1
  while (end < samples.length && sampleTime(samples[end]) < time) end++
  if (end === samples.length) return transform(samples[end - 1])
  const a = samples[end - 1], b = samples[end]
  const elapsed = sampleTime(b) - sampleTime(a)
  if (elapsed < 1e-8) return transform(a)
  const mix = (time - sampleTime(a)) / elapsed
  const p = transform(a), q = transform(b)
  const dot = p[3] * q[3] + p[4] * q[4] + p[5] * q[5] + p[6] * q[6]
  const sign = dot < 0 ? -1 : 1
  const rotation = [3, 4, 5, 6].map(i => p[i] * (1 - mix) + q[i] * mix * sign)
  const norm = Math.hypot(...rotation) || 1
  return [p[0] + (q[0] - p[0]) * mix, p[1] + (q[1] - p[1]) * mix, p[2] + (q[2] - p[2]) * mix,
    rotation[0] / norm, rotation[1] / norm, rotation[2] / norm, rotation[3] / norm]
}

function quat(transform: PoseTransform): PoseQuaternion {
  return [transform[3], transform[4], transform[5], transform[6]]
}

function inverseQuat([x, y, z, w]: PoseQuaternion): PoseQuaternion {
  return [-x, -y, -z, w]
}

function normalizeVector(vector: PoseVector): PoseVector {
  const length = Math.hypot(...vector)
  return length > 1e-8 ? [vector[0] / length, vector[1] / length, vector[2] / length] : [0, 0, 0]
}

function multiplyQuat([x, y, z, w]: PoseQuaternion, [a, b, c, d]: PoseQuaternion): PoseQuaternion {
  return [w * a + x * d + y * c - z * b, w * b - x * c + y * d + z * a,
    w * c + x * b - y * a + z * d, w * d - x * a - y * b - z * c]
}

function rotate([x, y, z, w]: PoseQuaternion, [a, b, c]: PoseVector): PoseVector {
  const i = 2 * (y * c - z * b), j = 2 * (z * a - x * c), k = 2 * (x * b - y * a)
  return [a + w * i + y * k - z * j, b + w * j + z * i - x * k, c + w * k + x * j - y * i]
}

function compose(parent: PoseTransform, local: PoseTransform): PoseTransform {
  const rotation = quat(parent)
  const [x, y, z] = rotate(rotation, [local[0], local[1], local[2]])
  return [parent[0] + x, parent[1] + y, parent[2] + z, ...multiplyQuat(rotation, quat(local))]
}

export function poseRelativeTo(world: PoseTransform, parent: PoseTransform): PoseTransform {
  const rotation = inverseQuat(quat(parent))
  const position = rotate(rotation, [world[0] - parent[0], world[1] - parent[1], world[2] - parent[2]])
  return [...position, ...multiplyQuat(rotation, quat(world))]
}
