import type { KinemaRootDelta } from './root-motor.ts'

export interface CurveKey {
  time: number
  value: number
  inTangent: number
  outTangent: number
  weightedMode: number
}

export interface KinemaClip {
  source: string
  length: number
  startFrame: number
  frameCount: number
  loop: boolean
  curves: { property: string; keys: CurveKey[] }[]
}

const radians = Math.PI / 180

export function sampleKinemaCurve(keys: readonly CurveKey[], time: number): number {
  const first = keys[0]
  const last = keys[keys.length - 1]
  if (time <= first.time) return first.value
  if (time >= last.time) return last.value

  let low = 0
  let high = keys.length - 1
  while (high - low > 1) {
    const middle = (low + high) >>> 1
    if (time >= keys[middle].time) low = middle
    else high = middle
  }

  const from = keys[low]
  const to = keys[high]
  const span = to.time - from.time
  const t = (time - from.time) / span
  const squared = t * t
  const cubed = squared * t
  return (2 * cubed - 3 * squared + 1) * from.value
    + (cubed - 2 * squared + t) * from.outTangent * span
    + (-2 * cubed + 3 * squared) * to.value
    + (cubed - squared) * to.inTangent * span
}

export function rotateKinemaDelta(delta: KinemaRootDelta, yaw: number) {
  const sin = Math.sin(yaw * radians)
  const cos = Math.cos(yaw * radians)
  const x = delta.x
  delta.x = cos * x + sin * delta.z
  delta.z = cos * delta.z - sin * x
  return delta
}

export function createKinemaRootCurve(clip: KinemaClip) {
  function channel(property: string) {
    const keys = clip.curves.find(curve => curve.property === property)?.keys
    if (!keys?.length || keys.some(key => key.weightedMode !== 0)) {
      throw new Error(`Unsupported Kinema root ${clip.source} ${property}`)
    }
    return keys
  }

  const x = channel('m_LocalPosition.x')
  const z = channel('m_LocalPosition.z')
  const rotationY = channel('m_LocalRotation.y')
  const rotationW = channel('m_LocalRotation.w')
  const delta: KinemaRootDelta = { x: 0, z: 0, yaw: 0 }

  function yaw(time: number) {
    return 2 * Math.atan2(sampleKinemaCurve(rotationY, time), sampleKinemaCurve(rotationW, time)) / radians
  }

  function between(from: number, to: number) {
    const fromYaw = yaw(from)
    if (clip.loop && to < from) {
      const endYaw = yaw(clip.length)
      const startYaw = yaw(0)
      delta.x = sampleKinemaCurve(x, to) - sampleKinemaCurve(x, 0)
      delta.z = sampleKinemaCurve(z, to) - sampleKinemaCurve(z, 0)
      rotateKinemaDelta(delta, endYaw - startYaw)
      delta.x += sampleKinemaCurve(x, clip.length) - sampleKinemaCurve(x, from)
      delta.z += sampleKinemaCurve(z, clip.length) - sampleKinemaCurve(z, from)
      delta.yaw = (endYaw - fromYaw) + (yaw(to) - startYaw)
    } else {
      delta.x = sampleKinemaCurve(x, to) - sampleKinemaCurve(x, from)
      delta.z = sampleKinemaCurve(z, to) - sampleKinemaCurve(z, from)
      delta.yaw = yaw(to) - fromYaw
    }
    return rotateKinemaDelta(delta, -fromYaw)
  }

  return { between }
}
