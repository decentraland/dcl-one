import assert from 'node:assert/strict'
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { advance, heading, project, RUN_SPEED } from '../src/dynamics.ts'
import { clips, clipPath, GroundAnimator } from '../src/matcher.ts'
import { advance as advanceArcade, wrapAngle } from '../arcade/controller.ts'

// Same fwd step function and JSONL frame conventions as the LOCOMOTION harness.
const events = [[0, 0], [0.25, 1], [1.75, -1], [3.25, 0]]
const modes = ['matching', 'simple']
const output = new URL('../.local/replay/', import.meta.url)
await mkdir(output, { recursive: true })

function run(mode, fps, simulateMissedTick) {
  const motion = { vx: 0, vz: 0, ax: 0, az: 0, yaw: 0, yawRate: 0 }
  const animator = new GroundAnimator()
  const frames = []
  let feedback
  let frame = 0, event = 0, fwd = 0, distance = 0, t = 0
  while (t < 4.65) {
    const before = fwd
    while (event < events.length && t + 1e-8 >= events[event][0]) {
      fwd = events[event++][1]
    }
    const tickMissed = simulateMissedTick && frame % 11 === 7
    const dt = (tickMissed ? 2 : 1) / fps
    const intent = { vx: 0, vz: fwd * RUN_SPEED }
    const turn = heading(motion, intent) - motion.yaw < 0 ? -1 : 1
    const sampleStart = performance.now()
    const pose = animator.step(mode, motion, intent, dt, feedback, before !== fwd, turn)
    const selectorMs = performance.now() - sampleStart
    const start = feedback?.src === clipPath(pose.clip) ? feedback.playbackTime : 0
    const end = (pose.seek ?? start) + dt * pose.speed
    feedback = { src: clipPath(pose.clip), playbackTime: pose.clip.loop ? end % pose.clip.duration : Math.min(end, pose.clip.duration) }
    advance(motion, intent, dt)
    distance += motion.vz * dt
    frames.push({ type: 'frame', i: frame++, t, dt, in: { fwd, right: 0, walk: false, sprint: false }, pos: [0, 0, distance],
      vel: [motion.vx, 0, motion.vz], yaw: motion.yaw * 180 / Math.PI,
      extra: { clip: pose.clip.name, kind: pose.clip.kind, seek: pose.seek, cursor: feedback.playbackTime, selectorMs } })
    t += dt
  }
  const pivot = frames.find(row => row.extra.kind === 'pivot')
  const crossing = frames.find(row => row.t >= 1.75 && row.vel[2] <= 0)
  assert(pivot && pivot.t >= 1.75 - 1e-8 && pivot.t - 1.75 <= 2 / fps, 'Pivot must start within one scheduled reply')
  assert(crossing && crossing.t - pivot.t > 0.18 && crossing.t - pivot.t < 0.52, 'Reversal must brake through zero')
  assert(frames.find(row => row.t > 2.6 && row.vel[2] < -3), 'Reversal must recover running speed')
  assert(frames.some(row => row.extra.kind === 'start') && frames.some(row => row.extra.kind === 'stop'))
  assert(frames.every(row => row.extra.seek === undefined || row.extra.seek >= 0))
  for (let i = 1; i < frames.length; i++) {
    assert(!(frames[i].extra.clip === frames[i - 1].extra.clip && frames[i].extra.seek !== undefined), 'Same source must not be re-seeked each tick')
  }
  const label = `${mode}-${fps}${simulateMissedTick ? '-late' : ''}`
  return { label, frames, pivot, crossing }
}

for (const clip of clips) {
  assert(clip.entry <= clip.lastEntry && clip.lastEntry < clip.frames)
  assert(clip.duration > 0 && clip.frames === Math.round(clip.duration * 30) + 1)
  const bytes = await readFile(new URL(`../${clipPath(clip)}`, import.meta.url))
  assert.equal(bytes.subarray(0, 4).toString(), 'glTF')
  assert.equal(bytes.readUInt32LE(8), bytes.length)
  const doc = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)))
  assert.equal(doc.nodes[doc.scenes[0].nodes[0]].name, 'Armature')
  assert.equal(doc.animations.length, 1)
  const animation = doc.animations[0]
  assert.equal(animation.name, `${clip.name}_Avatar`)
  assert(Math.abs(doc.accessors[animation.samplers[0].input].max[0] - clip.duration) < 1e-5)
  assert(animation.channels.some(channel => doc.nodes[channel.target.node].name === 'Avatar_LeftFoot'))
  assert(animation.channels.some(channel => doc.nodes[channel.target.node].name === 'Avatar_RightFoot'))
  const hips = animation.channels.find(channel => channel.target.path === 'translation' && doc.nodes[channel.target.node].name === 'Avatar_Hips')
  assert(hips)
  const rest = doc.nodes[hips.target.node].translation
  const track = doc.accessors[animation.samplers[hips.sampler].output]
  const base = 28 + bytes.readUInt32LE(12) + (doc.bufferViews[track.bufferView].byteOffset ?? 0) + (track.byteOffset ?? 0)
  const rigScale = doc.nodes[doc.scenes[0].nodes[0]].scale[0]
  for (let key = 0; key < track.count; key++) {
    const displacement = rest.map((value, axis) => bytes.readFloatLE(base + (key * 3 + axis) * 4) - value)
    assert(Math.hypot(...displacement) * rigScale < 0.4, `${clip.name} hips drifted away from the grounded rig`)
  }
}

// Check the scene predictor integrates the same velocity step it actually uses.
const intent = { vx: 0, vz: -RUN_SPEED }
const start = { vx: 0, vz: RUN_SPEED, ax: 0, az: 0, yaw: 0, yawRate: 0 }
const projected = new Float32Array(12)
project(start, intent, projected, 0)
let integral = 0
for (let i = 0; i < 200; i++) {
  advance(start, intent, 0.001)
  integral += start.vz * 0.001
}
assert(Math.abs(integral - projected[1]) < 0.005)
assert(Math.abs(Math.sin(start.yaw) - projected[2]) < 0.005)

for (const fps of [30, 60, 120]) {
  for (const late of [false, true]) {
    const [matching, simple] = modes.map(mode => run(mode, fps, late))
    assert.deepEqual(matching.frames.map(row => row.pos), simple.frames.map(row => row.pos), 'Modes must share dynamics')
    for (const result of [matching, simple]) {
      const { label, frames, pivot, crossing } = result
      const header = { type: 'header', format: 1, client: 'synthetic', scenario: 'ground-w-to-s-180', fps_target: fps, late, events }
      await writeFile(new URL(`${label}.jsonl`, output), [header, ...frames].map(record => JSON.stringify(record)).join('\n') + '\n')
      console.log(`${label.padEnd(18)} pivot at ${(pivot.t - 1.75).toFixed(3)} s, seek ${pivot.extra.seek.toFixed(3)} s, velocity reverses at ${(crossing.t - 1.75).toFixed(3)} s`)
    }
  }
}

const flowProfiles = JSON.parse(await readFile(new URL('../arcade/flow-profile.json', import.meta.url), 'utf8'))
const startArcade = speed => ({ speed, directionX: 0, directionZ: 1, vx: 0, vz: speed, yaw: 0 })
for (const fps of [30, 60, 120]) {
  const dt = 1 / fps
  for (const [gait, speed] of [['Walk', 1.5], ['Jog', 8], ['Run', 10]]) {
    const flow = flowProfiles[gait]
    const back = { x: 0, z: -1, speed }
    const motion = startArcade(speed)
    let reversal, planted = false
    for (let i = 1; i <= fps; i++) {
      const before = motion.yaw
      advanceArcade(motion, back, dt, -1, 'flow', flow)
      assert(wrapAngle(motion.yaw - before) <= 1e-8, 'Yaw proceeds monotonically toward the selected side')
      if (motion.vz === 0) planted = true
      if (motion.vz < 0) reversal ??= i * dt
    }
    assert(planted && reversal >= flow.brake + flow.plant - 1e-8 && reversal <= flow.brake + flow.plant + dt + 1e-8)
    assert.equal(motion.vz, -speed)
    const cancelled = startArcade(speed)
    advanceArcade(cancelled, back, dt, -1, 'flow', flow)
    advanceArcade(cancelled, { x: 0, z: 1, speed }, dt, -1, 'flow', flow)
    assert(cancelled.flow === undefined && cancelled.vz > 0, 'New input cancels the turn')
    console.log(`flow-${fps}-${speed}        velocity reverses at ${reversal.toFixed(3)} s after a planted step`)
  }
  const flow = flowProfiles.Jog
  const original = startArcade(8)
  const candidate = startArcade(8)
  for (let i = 0; i < fps / 2; i++) {
    const right = { x: 1, z: 0, speed: 8 }
    advanceArcade(original, right, dt, 1, 'brake', flow)
    advanceArcade(candidate, right, dt, 1, 'flow', flow)
  }
  assert.deepEqual([candidate.vx, candidate.vz, candidate.yaw], [original.vx, original.vz, original.yaw], '90° keeps its movement profile')
  const blocked = startArcade(8)
  advanceArcade(blocked, { x: 0, z: -1, speed: 8 }, dt, 1, 'flow', flow, { x: 0, z: 0 })
  assert(blocked.flow === undefined, 'A blocked capsule has no momentum to brake')
}
