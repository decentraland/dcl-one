import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspSteering} from '../../references/gasp-mover/offset-root.ts'
import {composeGaspWorldPose} from '../../references/gasp-mover/clip-library.ts'
import {createGaspOrientationWarp, gaspOrientationWarpVelocity} from '../../references/gasp-mover/orientation-warp.ts'
import {poseRelativeTo} from '../../references/gasp-mover/pose-query.ts'
import {createGaspRootMotionTracks} from '../../references/gasp-mover/root-motion.ts'

const args = process.argv.slice(2)
const [bank, framesPath, graphPath, warpPath] = args.filter(arg => !arg.startsWith('--'))
const disabledPath = args.find(arg => arg.startsWith('--disabled='))?.slice(11)
assert(warpPath, 'Pass the live bank, stock pose trace, detailed native root graph trace and decoded warp events')

const radians = Math.PI / 180
const yaw = transform => 2 * Math.atan2(transform[5], transform[6])
const wrap = radians => Math.atan2(Math.sin(radians), Math.cos(radians))
const lines = async path => (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const [meta, rootBytes, poseRows, graphRows, warpRows, disabledRows] = await Promise.all([
  readFile(join(bank, 'manifest.json'), 'utf8').then(JSON.parse), readFile(join(bank, 'root-tracks.bin')),
  lines(framesPath), lines(graphPath), lines(warpPath), disabledPath && lines(disabledPath)
])
const frames = poseRows.filter(row => row.type === 'frame')
const graphs = graphRows.filter(row => row.type === 'frame')
const disabled = disabledRows?.filter(row => row.type === 'frame')
assert.equal(poseRows[0].tape.name, graphRows[0].tape.name)
assert.equal(frames.length, graphs.length)
if (disabled) {
  assert.equal(poseRows[0].tape.name, disabledRows[0].tape.name)
  assert.equal(frames.length, disabled.length)
}
const tracks = createGaspRootMotionTracks(meta.clips, meta.timing, rootBytes)
const runtime = createGaspOrientationWarp(meta.clips.bones, meta.clips.parents)
const pose = new Float32Array(meta.clips.bones.length * 7)
const component = pose.slice(), origin = [0,0,0,0,0,0,1]
const feet = ['ik_foot_l', 'ik_foot_r']
const ikRoot = 'ik_foot_root'
const boneOffset = name => meta.clips.bones.indexOf(name) * 7
const byTick = new Map()
for (const event of warpRows.filter(row => row.type === 'warp')) {
  const tick = Math.round((event.time - frames[0].recordingTime) / frames[0].dt)
  // The five cloned orientation controls in the UE 5.8.4 Mover default graph.
  const slot = (311 - event.node) / 13
  if (!Number.isInteger(slot) || slot < 0 || slot >= 5) continue
  const key = `${tick}:${slot}`
  let signals = byTick.get(key)
  if (!signals) byTick.set(key, signals = {})
  signals[event.key] = event.value
}

const playerAt = new Map()
let checked = 0, maxAngle = 0, maxDelta = 0, squaredAngle = 0, worstAngle
let footSamples = 0, maxFoot = 0
for (const [tick, row] of frames.entries()) {
  const graph = graphs[tick].animationRoot
  const players = graph.stacks.find(stack => stack.ref === 'AnimGraphNode_BlendStack').players
  const native = row.blendStackSources.find(source => source.role === 'main')?.nodes
    ?.find(node => node.kind === 'AnimNode_BlendStack')?.players ?? []
  const rootYaw = yaw(frames[Math.max(0, tick - 1)].joints.root)
  const state = row.animationState
  const velocity = gaspOrientationWarpVelocity(state.LastNonZeroVelocity[0], state.LastNonZeroVelocity[1],
    state.Trj_NearFutureVelocity[0], state.Trj_NearFutureVelocity[1], state.Trj_CurrentAngularVelocity[2])

  for (const [depth, player] of players.entries()) {
    const {asset, phaseSec:phase, poseLinkIndex:slot} = player
    if (slot < 0) continue
    const current = native[depth]
    assert(current?.phaseSec === phase && current?.asset === asset, `Mismatched native runs at tick ${tick}`)
    const previous = playerAt.get(slot)
    const continues = previous?.asset === asset && Math.abs(previous.elapsed + row.dt - current.blendElapsed) < .001
    const sample = continues ? previous : {asset, steering:[createGaspSteering(), createGaspSteering()]}
    const begin = continues ? previous.phase : Math.fround(Math.max(0, phase - row.dt * current.rate))
    let advance = phase - begin
    if (current.loop && advance < 0) advance += current.durationSec
    const input = tracks.extract(asset, begin, advance, current.loop, {})

    for (const [index, steering] of sample.steering.entries()) {
      const ref = 2 * slot + index
      const node = graph.steeringNodes.find(node => node.ref === 'AnimGraphNode_Steering' + (ref ? `_${ref}` : ''))
      if (node?.asset !== asset || !node.TargetOrientation) continue
      input.yaw = steering.step({deltaYaw:input.yaw, deltaTravel:Math.hypot(input.x, input.y, input.z),
        lookaheadYaw:node.rawLookahead ? yaw(node.rawLookahead) : 0, visualRootYaw:rootYaw,
        targetYaw:2 * Math.atan2(node.TargetOrientation[2], node.TargetOrientation[3]), dt:row.dt,
        alpha:node.ActualAlpha, rootMotionThreshold:node.RootMotionThreshold * radians,
        minSteeringSpeed:node.DisableSteeringBelowSpeed, minAdditiveSpeed:node.DisableAdditiveBelowSpeed,
        minScaleRatio:node.MinScaleRatio, maxScaleRatio:node.MaxScaleRatio, proceduralHalfLife:node.ProceduralTargetTime})
    }

    const observed = byTick.get(`${tick}:${slot}`)
    const expectedDelta = observed?.['Root Motion Translation Delta']
    if (expectedDelta) {
      // Stride Warping changes the travel magnitude before Orientation Warping.
      // Condition on that magnitude while retaining the source track's direction.
      const distance = Math.hypot(input.x, input.y)
      if (distance > 1e-8) {
        const scale = Math.hypot(expectedDelta[0], expectedDelta[1]) / distance
        input.x *= scale
        input.y *= scale
      }
    }
    const warp = graph.warpNodes.find(node => node.ref === 'AnimGraphNode_OrientationWarping' + (slot ? `_${slot}` : ''))
    pose.fill(0)
    for (let i = 6; i < pose.length; i += 7) pose[i] = 1
    const raw = disabled?.[tick]
    const rawPlayers = raw?.animationRoot.stacks.find(stack => stack.ref === 'AnimGraphNode_BlendStack').players ?? []
    const compareFeet = expectedDelta && rawPlayers.length === 1 && players.length === 1 &&
      rawPlayers[0].phaseSec === phase && rawPlayers[0].asset === asset
    if (compareFeet) {
      pose.set(poseRelativeTo(raw.joints[ikRoot], raw.joints.root), boneOffset(ikRoot))
      for (const foot of feet) pose.set(poseRelativeTo(raw.joints[foot], raw.joints[ikRoot]), boneOffset(foot))
    }
    const angle = runtime.apply(sample, pose, input, {...velocity, slot, active:player.active, frame:tick, dt:row.dt,
      alpha:warp.ActualAlpha, rootYaw})
    if (compareFeet) {
      runtime.resetSampleRoot(pose)
      composeGaspWorldPose(pose, meta.clips.parents, origin, component)
      for (const foot of feet) {
        const [x,y,z] = poseRelativeTo(row.joints[foot], row.joints.root)
        const i = boneOffset(foot)
        maxFoot = Math.max(maxFoot, Math.hypot(component[i] - x, component[i+1] - y, component[i+2] - z))
        footSamples++
      }
    }
    sample.phase = phase
    sample.elapsed = current.blendElapsed
    playerAt.set(slot, sample)
    if (!expectedDelta) continue

    checked++
    const nativeAngle = observed['Actual Orientation Angle Degrees']
    const error = Math.abs(wrap(angle - nativeAngle * radians)) / radians
    squaredAngle += error ** 2
    if (error > maxAngle) {
      maxAngle = error
      worstAngle = {tick, slot, asset, nativeDegrees:nativeAngle, actualDegrees:angle / radians}
    }
    maxDelta = Math.max(maxDelta, Math.hypot(input.x - expectedDelta[0], input.y - expectedDelta[1]))
  }
}

assert(checked > 25, 'Expected a native capture with active Orientation Warping')
if (disabled) assert(footSamples > 20, 'Expected matching single-layer frames for the native A/B joint comparison')
console.log(JSON.stringify({scenario:poseRows[0].tape.name, checked, maxAngleDegrees:maxAngle,
  rmsAngleDegrees:Math.sqrt(squaredAngle / checked), maxDeltaCm:maxDelta, worstAngle,
  footSamples, maxFootCm:footSamples ? maxFoot : undefined}))
if (args.includes('--verify') && (maxAngle > .02 || maxDelta > .001 || maxFoot > .025)) process.exitCode = 1
