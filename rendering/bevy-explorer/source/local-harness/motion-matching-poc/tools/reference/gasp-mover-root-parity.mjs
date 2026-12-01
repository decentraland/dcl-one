import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createGaspOffsetRoot} from '../../references/gasp-mover/offset-root.ts'

const radians = Math.PI / 180
const unityTransform = [0, 0, 0, 0, 0, 0, 1]
const rotation = ({3: x, 4: y, 5: z, 6: w}) => Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
const angleError = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))) / radians
const mode = value => {
  if (value === 0) return 'accumulate'
  if (value === 1) return 'interpolate'
  assert.equal(value, 5, 'Unexpected non-planar animation root mode')
  return 'release'
}

const files = process.argv.slice(2)
assert(files.length > 0, 'Pass complete native captures from the -RootProbe build')
for (const file of files) {
  const rows = (await readFile(file, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const header = rows.shift(), complete = rows.pop()
  assert.equal(header.type, 'header')
  assert.equal(complete.type, 'complete')
  assert.equal(complete.frames, rows.length)
  const offset = createGaspOffsetRoot()
  const peaks = {nodePositionCm: 0, nodeHeadingDeg: 0, bonePositionCm: 0, boneHeadingDeg: 0}
  const options = new Set()
  let samples = 0, attributes = 0
  for (const row of rows) {
    const data = row.animationRoot
    assert.equal(data.offsetNodes.length, 1, 'Expected one native Offset Root Bone node')
    const [node] = data.offsetNodes
    if (!samples) offset.reset(row.meshWorld[0], row.meshWorld[1], rotation(row.meshWorld))
    assert(!node.clampToRotationVelocity && (!node.clampToTranslationVelocity || node.maxTranslationError === 0),
      'Expected stock flat graph settings')
    const delta = data.motionAttribute ?? unityTransform
    const input = {
      componentX: row.meshWorld[0], componentY: row.meshWorld[1], componentYaw: rotation(row.meshWorld),
      deltaX: delta[0], deltaY: delta[1], deltaYaw: rotation(delta), dt: row.dt,
      translationMode: mode(node.translationMode), rotationMode: mode(node.rotationMode),
      translationHalfLife: node.translationHalfLife, rotationHalfLife: node.rotationHalfLife,
      maxTranslationError: node.maxTranslationError, maxRotationError: node.maxRotationError * radians
    }
    const sdk = offset.step(input)
    options.add(JSON.stringify([input.translationMode, input.rotationMode, node.maxTranslationError, node.maxRotationError]))
    peaks.nodePositionCm = Math.max(peaks.nodePositionCm, Math.hypot(sdk.x - node.simulatedWorld[0], sdk.y - node.simulatedWorld[1]))
    peaks.nodeHeadingDeg = Math.max(peaks.nodeHeadingDeg, angleError(sdk.yaw, rotation(node.simulatedWorld)))
    peaks.bonePositionCm = Math.max(peaks.bonePositionCm, Math.hypot(sdk.x - row.joints.root[0], sdk.y - row.joints.root[1]))
    peaks.boneHeadingDeg = Math.max(peaks.boneHeadingDeg, angleError(sdk.yaw, rotation(row.joints.root)))
    attributes += Number(Boolean(data.motionAttribute))
    samples++
  }
  console.log(JSON.stringify({scenario: header.tape.name, input: 'native post-graph RootMotionDelta', samples, attributes, modes: [...options].map(JSON.parse), peaks}))
  assert(attributes > 10, 'Missing the native root-motion attribute')
  assert(peaks.nodePositionCm < .2 && peaks.nodeHeadingDeg < .1, 'Offset root missed the native simulated transform')
  assert(peaks.bonePositionCm < .2 && peaks.boneHeadingDeg < .1, 'Offset root missed the native final root bone')
}
