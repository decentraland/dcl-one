import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { kinemaLocomotionAsset } from '../../references/controllers/kinema.ts'
import { decodeKinemaLocomotion, kinemaAssetMagic, kinemaAssetVersion, kinemaChannels } from '../../references/controllers/kinema/asset.ts'

const directory = resolve(import.meta.dirname, '../../.local/ground-parity/kinema-build')
const read = async name => JSON.parse(await readFile(join(directory, name), 'utf8'))
const [matcher, pose] = await Promise.all([read('matcher-source.json'), read('query-pose-source.json')])
assert.equal(pose.clips.length, matcher.clips.length)
assert(matcher.clips.every(clip => clip.loop) && matcher.frames.every(frame => !frame.IsMirrored),
  'Expected the original Kinema looping locomotion clips')
assert.equal(matcher.frames.length * matcher.dimension, matcher.features.length)
assert.deepEqual(matcher.queryBones, ['mixamorig1:Hips', 'mixamorig1:LeftFoot', 'mixamorig1:RightFoot'])
assert.equal(matcher.queryBones.length, pose.queryIndices.length)

const channels = [...matcher.clips, ...pose.clips].flatMap(clip => clip.curves)
const curvelength = channels.reduce((bytes, curve) => bytes + 3 + curve.keys.length * 16, 0)
const bytes = Buffer.alloc(
  12 + (matcher.trajectoryTimes.length + matcher.mean.length + matcher.std.length) * 4
  + pose.queryIndices.length + pose.joints.length * 41
  + matcher.frames.length * 9 + matcher.features.length * 4 + matcher.clips.length * 10 + curvelength,
)
let offset = 0
const u8 = value => { offset = bytes.writeUInt8(value, offset) }
const u16 = value => { offset = bytes.writeUInt16LE(value, offset) }
const u32 = value => { offset = bytes.writeUInt32LE(value, offset) }
const f32 = value => {
  assert(Number.isFinite(value), 'Non-finite Kinema source curve or feature')
  offset = bytes.writeFloatLE(value, offset)
}
const vec3 = ({ x, y, z }) => {
  f32(x)
  f32(y)
  f32(z)
}

function writeCurves(curves, forPose) {
  u8(curves.length)
  for (const curve of curves) {
    const [joint, property] = forPose ? curve.property.split(':') : [0, curve.property]
    const channel = kinemaChannels.indexOf(property)
    assert(channel >= 0 && curve.keys.length, 'Unexpected Kinema curve ' + curve.property)
    u8(Number(joint) * kinemaChannels.length + channel)
    u16(curve.keys.length)
    for (const key of curve.keys) {
      assert.equal(key.weightedMode, 0, 'Expected unweighted procedural curves')
      f32(key.time)
      f32(key.value)
      f32(key.inTangent)
      f32(key.outTangent)
    }
  }
}

u32(kinemaAssetMagic)
u16(kinemaAssetVersion)
u8(matcher.dimension)
u8(matcher.trajectoryTimes.length)
u8(matcher.clips.length)
u8(pose.joints.length)
u16(matcher.frames.length)
matcher.trajectoryTimes.forEach(f32)
matcher.mean.forEach(f32)
matcher.std.forEach(f32)
pose.queryIndices.forEach(u8)
for (const joint of pose.joints) {
  u8(joint.parent + 1)
  vec3(joint.position)
  vec3(joint.rotation)
  f32(joint.rotation.w)
  vec3(joint.scale)
}
for (const frame of matcher.frames) {
  u8(frame.ClipIndex)
  f32(frame.Time)
}
matcher.footPhases.forEach(f32)
matcher.features.forEach(f32)
for (const clip of matcher.clips) {
  f32(clip.length)
  u16(clip.startFrame)
  u16(clip.frameCount)
  writeCurves(clip.curves, false)
}
for (const clip of pose.clips) writeCurves(clip.curves, true)
assert.equal(offset, bytes.length)
const decoded = decodeKinemaLocomotion(new Uint8Array(bytes))
assert.deepEqual(decoded.matcher.features, matcher.features)
assert.deepEqual(decoded.pose.queryIndices, pose.queryIndices)
const file = join(directory, kinemaLocomotionAsset)
await writeFile(file, bytes)
console.log(file, bytes.length + ' bytes')
