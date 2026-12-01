import type { KinemaMatcherSource } from './matcher.ts'
import type { KinemaQueryPoseSource } from './query-pose.ts'

export const kinemaAssetMagic = 0x414e494b
export const kinemaAssetVersion = 1
export const kinemaChannels = [
  'm_LocalPosition.x', 'm_LocalPosition.y', 'm_LocalPosition.z',
  'm_LocalRotation.x', 'm_LocalRotation.y', 'm_LocalRotation.z', 'm_LocalRotation.w',
]
const queryBones = ['mixamorig1:Hips', 'mixamorig1:LeftFoot', 'mixamorig1:RightFoot']

export function decodeKinemaLocomotion(bytes: Uint8Array<ArrayBuffer>): {
  matcher: KinemaMatcherSource
  pose: KinemaQueryPoseSource
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  function u8() { return view.getUint8(offset++) }
  function u16() {
    const value = view.getUint16(offset, true)
    offset += 2
    return value
  }
  function u32() {
    const value = view.getUint32(offset, true)
    offset += 4
    return value
  }
  function f32() {
    const value = view.getFloat32(offset, true)
    offset += 4
    return value
  }
  const array = <T>(length: number, read: (i: number) => T): T[] =>
    Array.from({ length }, (_, i) => read(i))
  const vec3 = () => ({ x: f32(), y: f32(), z: f32() })

  if (u32() !== kinemaAssetMagic || u16() !== kinemaAssetVersion) {
    throw new Error('Unsupported Kinema locomotion data')
  }
  const dimension = u8()
  const trajectoryCount = u8()
  const clipCount = u8()
  const jointCount = u8()
  const frameCount = u16()
  if (dimension !== trajectoryCount * 4 + queryBones.length * 6 + 2
    || !clipCount || !frameCount || jointCount < queryBones.length
    || dimension * frameCount * 4 > view.byteLength) {
    throw new Error('Invalid Kinema locomotion data dimensions')
  }
  const trajectoryTimes = array(trajectoryCount, f32)
  const mean = array(dimension, f32)
  const std = array(dimension, f32)
  const jointIndices = array(queryBones.length, u8)
  const joints = array(jointCount, () => {
    const parent = u8() - 1
    const position = vec3()
    const rotation = { ...vec3(), w: f32() }
    return { parent, position, rotation, scale: vec3() }
  })
  const frames = array(frameCount, () => ({ ClipIndex: u8(), Time: f32(), IsMirrored: false }))
  const footPhases = array(frameCount, f32)
  const features = array(frameCount * dimension, f32)

  function readCurves(forPose: boolean) {
    return array(u8(), () => {
      const channel = u8()
      const part = kinemaChannels[channel % kinemaChannels.length]
      const property = forPose ? `${Math.floor(channel / kinemaChannels.length)}:${part}` : part
      return {
        property,
        keys: array(u16(), () => ({
          time: f32(), value: f32(), inTangent: f32(), outTangent: f32(), weightedMode: 0,
        })),
      }
    })
  }
  const clips = array(clipCount, (i) => ({
    source: 'Kinema clip ' + i,
    length: f32(),
    startFrame: u16(),
    frameCount: u16(),
    loop: true,
    curves: readCurves(false),
  }))
  const poseClips = array(clipCount, () => ({ curves: readCurves(true) }))
  if (offset !== view.byteLength || jointIndices.some(i => i >= joints.length)
    || joints.some((joint, i) => joint.parent >= i)) {
    throw new Error('Incomplete or invalid Kinema locomotion data')
  }
  return {
    matcher: { dimension, trajectoryTimes, mean, std, queryBones, frames, footPhases, features, clips },
    pose: { queryIndices: jointIndices, joints, clips: poseClips },
  }
}
