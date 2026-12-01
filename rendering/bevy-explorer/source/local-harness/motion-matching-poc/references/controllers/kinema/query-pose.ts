import { sampleKinemaCurve, type CurveKey } from './root-curve.ts'
import type { KinemaQueryPose } from './matcher.ts'

interface Vec3 { x: number; y: number; z: number }
interface Rotation extends Vec3 { w: number }

export interface KinemaQueryPoseSource {
  joints: { parent: number; position: Vec3; rotation: Rotation; scale: Vec3 }[]
  queryIndices: number[]
  clips: { curves: { property: string; keys: CurveKey[] }[] }[]
}

const radians = Math.PI / 180
const blendTime = 0.15
const f = Math.fround
const origin = (): Vec3 => ({ x: 0, y: 0, z: 0 })
const identity = (): Rotation => ({ x: 0, y: 0, z: 0, w: 1 })

function multiply(out: Rotation, a: Rotation, b: Rotation) {
  const x = a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y
  const y = a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x
  const z = a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w
  out.w = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
  out.x = x
  out.y = y
  out.z = z
}

function applyRotation(out: Vec3, vector: Vec3, q: Rotation) {
  const cx = 2 * (q.y * vector.z - q.z * vector.y)
  const cy = 2 * (q.z * vector.x - q.x * vector.z)
  const cz = 2 * (q.x * vector.y - q.y * vector.x)
  const x = vector.x + q.w * cx + q.y * cz - q.z * cy
  const y = vector.y + q.w * cy + q.z * cx - q.x * cz
  const z = vector.z + q.w * cz + q.x * cy - q.y * cx
  out.x = x
  out.y = y
  out.z = z
}

function toAxisAngle(out: Vec3, q: Rotation) {
  const w = Math.min(1, Math.abs(f(q.w)))
  const s = f(Math.sqrt(Math.max(0, f(1 - f(w * w)))))
  const angle = f(2 * f(Math.acos(w)))
  const sign = q.w < 0 ? -1 : 1
  out.x = s < 1e-6 ? 0 : f(f(q.x * sign / s) * angle)
  out.y = s < 1e-6 ? 0 : f(f(q.y * sign / s) * angle)
  out.z = s < 1e-6 ? 0 : f(f(q.z * sign / s) * angle)
}

function fromAxisAngle(out: Rotation, x: number, y: number, z: number) {
  const angle = Math.hypot(x, y, z)
  const ratio = angle < 1e-6 ? 0 : Math.sin(angle * 0.5) / angle
  out.x = x * ratio
  out.y = y * ratio
  out.z = z * ratio
  out.w = angle < 1e-6 ? 1 : Math.cos(angle * 0.5)
}

function normalize(q: Rotation) {
  const magnitude = Math.hypot(q.x, q.y, q.z, q.w) || 1
  q.x /= magnitude
  q.y /= magnitude
  q.z /= magnitude
  q.w /= magnitude
}

const jointState = () => ({
  localPosition: origin(), localRotation: identity(),
  previousPosition: origin(), previousRotation: identity(),
  olderPosition: origin(), olderRotation: identity(),
  offsetPosition: origin(), offsetRotation: origin(),
  offsetPositionVelocity: origin(), offsetRotationVelocity: origin(),
  worldPosition: origin(), worldRotation: identity(), worldScale: origin(),
})

const positionAxes = ['x', 'y', 'z'] as const
const rotationAxes = ['x', 'y', 'z', 'w'] as const

// Only the procedural ancestor chains of the three query points are sampled.
// The evaluated transforms are private to the movement search.
export function createKinemaQueryPose(source: Readonly<KinemaQueryPoseSource>): KinemaQueryPose & { joints: readonly ReturnType<typeof jointState>[] } {
  const joints = source.joints.map(joint => ({
    ...joint,
    ...jointState(),
  }))
  const samples = source.clips.map(clip => {
    const curves = new Map(clip.curves.map(curve => [curve.property, curve.keys]))
    if (clip.curves.some(curve => curve.keys.some(key => key.weightedMode !== 0))) {
      throw new Error('Unsupported weighted procedural Kinema query curve')
    }
    return joints.map((_, i) => ({
      position: positionAxes.map(axis => curves.get(`${i}:m_LocalPosition.${axis}`)),
      rotation: rotationAxes.map(axis => curves.get(`${i}:m_LocalRotation.${axis}`)),
    }))
  })
  const points = source.queryIndices.map(index => ({
    index, position: origin(), velocity: origin(),
  }))
  const inverse = identity()
  const offset = identity()
  const rootRotation = identity()
  const rootPosition = origin()
  let history = 0
  let blendElapsed = blendTime
  let moving = false

  function reset() {
    history = 0
    blendElapsed = blendTime
    moving = false
    rootPosition.x = rootPosition.y = rootPosition.z = 0
  }

  function sample(clip: number, phase: number, jumped: boolean, dt: number, x: number, z: number, yaw: number) {
    const switched = jumped && history >= 2
    if (switched) blendElapsed = 0
    const s = Math.min(1, blendElapsed / blendTime)
    const s2 = s * s
    const s3 = s2 * s
    const h00 = 2 * s3 - 3 * s2 + 1
    const h10 = (s3 - 2 * s2 + s) * blendTime
    const angle = yaw * radians * 0.5
    rootRotation.y = Math.sin(angle)
    rootRotation.w = Math.cos(angle)
    // On the level capture plane the native capsule settles at its contact
    // offset once root motion first requests a horizontal move.
    moving ||= x !== rootPosition.x || z !== rootPosition.z
    rootPosition.x = x
    rootPosition.y = moving ? 0.03 : 0
    rootPosition.z = z

    for (let i = 0; i < joints.length; i++) {
      const joint = joints[i]
      const channels = samples[clip][i]
      const p = joint.localPosition
      const r = joint.localRotation
      for (const [j, axis] of positionAxes.entries()) {
        const keys = channels.position[j]
        // Unity's generic root-motion node anchors the top Hips channel
        // to the character origin on the two extracted horizontal axes.
        const rest = joint.parent < 0 && axis !== 'y' ? 0 : joint.position[axis]
        p[axis] = keys ? sampleKinemaCurve(keys, phase) : rest
      }
      for (const [j, axis] of rotationAxes.entries()) {
        const keys = channels.rotation[j]
        r[axis] = keys ? sampleKinemaCurve(keys, phase) : joint.rotation[axis]
      }
      normalize(r)

      if (switched) {
        for (const axis of positionAxes) {
          joint.offsetPosition[axis] = joint.previousPosition[axis] - p[axis]
          joint.offsetPositionVelocity[axis] = (joint.previousPosition[axis] - joint.olderPosition[axis]) / dt
          inverse[axis] = -r[axis]
        }
        inverse.w = r.w
        multiply(offset, joint.previousRotation, inverse)
        toAxisAngle(joint.offsetRotation, offset)
        for (const axis of positionAxes) inverse[axis] = -joint.olderRotation[axis]
        inverse.w = joint.olderRotation.w
        multiply(offset, joint.previousRotation, inverse)
        toAxisAngle(joint.offsetRotationVelocity, offset)
        for (const axis of positionAxes) joint.offsetRotationVelocity[axis] /= dt
      }

      if (s < 1) {
        for (const axis of positionAxes) p[axis] += h00 * joint.offsetPosition[axis] + h10 * joint.offsetPositionVelocity[axis]
        const a = joint.offsetRotation
        const v = joint.offsetRotationVelocity
        fromAxisAngle(offset, h00 * a.x + h10 * v.x, h00 * a.y + h10 * v.y, h00 * a.z + h10 * v.z)
        multiply(r, offset, r)
      }
      Object.assign(joint.olderPosition, joint.previousPosition)
      Object.assign(joint.previousPosition, p)
      Object.assign(joint.olderRotation, joint.previousRotation)
      Object.assign(joint.previousRotation, r)

      const parent = joints[joint.parent]
      const parentPosition = parent?.worldPosition ?? rootPosition
      const parentRotation = parent?.worldRotation ?? rootRotation
      const parentScale = parent?.worldScale
      for (const axis of positionAxes) {
        const scale = parentScale?.[axis] ?? 1
        joint.worldPosition[axis] = p[axis] * scale
        joint.worldScale[axis] = joint.scale[axis] * scale
      }
      applyRotation(joint.worldPosition, joint.worldPosition, parentRotation)
      for (const axis of positionAxes) joint.worldPosition[axis] += parentPosition[axis]
      multiply(joint.worldRotation, parentRotation, r)
    }

    for (const point of points) {
      const position = joints[point.index].worldPosition
      for (const axis of positionAxes) {
        point.velocity[axis] = history > 0 ? (position[axis] - point.position[axis]) / dt : 0
        point.position[axis] = position[axis]
      }
    }
    blendElapsed += dt
    history++
  }

  function writeQuery(query: Float32Array, positionOffset: number, x: number, z: number, facing: number) {
    const sin = Math.sin(facing * radians)
    const cos = Math.cos(facing * radians)
    const velocityOffset = positionOffset + points.length * 3
    for (const [i, point] of points.entries()) {
      const localX = point.position.x - x
      const localZ = point.position.z - z
      const p = positionOffset + i * 3
      query[p] = cos * localX - sin * localZ
      query[p + 1] = point.position.y - rootPosition.y
      query[p + 2] = sin * localX + cos * localZ
      const v = velocityOffset + i * 3
      query[v] = cos * point.velocity.x - sin * point.velocity.z
      query[v + 1] = point.velocity.y
      query[v + 2] = sin * point.velocity.x + cos * point.velocity.z
    }
  }

  return { reset, sample, writeQuery, joints }
}
