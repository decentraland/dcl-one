import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspMoverLive} from '../../references/gasp-mover/live.ts'
import {gaspSpawnMeshHeightCm} from '../../references/gasp-mover/foot-placement.ts'

const stockMover = '/Game/Blueprints/SandboxCharacter_Mover.SandboxCharacter_Mover_C'
const centimetres = 100
const radians = Math.PI / 180
const focus = new Set(['root', 'pelvis', 'head', 'foot_l', 'foot_r', 'ball_l', 'ball_r'])
const [folder, ...args] = process.argv.slice(2)
const value = key => args.find(v => v.startsWith(key + '='))?.slice(key.length + 1)
const paths = args.filter(v => !v.startsWith('--'))
const boot = Number(value('--animation-boot') ?? 59)
assert(folder && paths.length, 'Pass the opt-in live air asset directory and original stock Mover traces')
const read = file => readFile(join(folder, file))
const meta = JSON.parse(await read('manifest.json'))
assert(meta.air, 'Expected a live air bank')
const f32 = data => new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4)
const [clips, roots, banks] = await Promise.all([
  read('clips.bin'), read('root-tracks.bin'), Promise.all(meta.banks.map(async (index, i) => ({
    index, data: f32(await read(`bank-${i}.f32`)),
    pca: index.pca ? f32(await read(`bank-${i}.pca.f32`)) : undefined,
  }))),
])

function player(row) {
  const source = row.blendStackSources.find(s => s.role === 'main')
  return source?.nodes.find(n => n.kind === 'AnimNode_BlendStack')?.players[0]
}

function track(joints) {
  return {frames: 0, motorCm: 0, clipMatches: 0, maxPhase: 0,
    bones: Object.fromEntries(joints.map(({name}) => [name, {squaredCm: 0, maxCm: 0, maxTick: -1, maxRotationDeg: 0}]))}
}

async function compare(path) {
  const [header, ...frames] = (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(header.pawn, stockMover, 'Expected the stock Mover pawn')
  assert.equal(header.movement, 'Mover')
  assert(frames.pop().frames === frames.length && frames.length === header.tape.frames.length, 'Incomplete native recording')
  const origin = frames[0].actor
  const floor = frames[0].meshWorld[2] - gaspSpawnMeshHeightCm
  const live = createGaspMoverLive(meta, clips, roots, banks, () => .5,
    header.tape.literal ? 'physical-key' : 'requested-gait')
  live.reset(2 * Math.atan2(origin[5], origin[6]), frames[0].input.cameraYawDegrees * radians,
    {animationBootFrames: boot, clockBootFrames: header.tape.warmup?.nativeBootFrames ?? 0})
  const groups = Object.fromEntries(['before', 'airborne', 'landing', 'recovery'].map(group => [group, track(live.joints)]))
  const switches = []
  let wasAir = false, beganAir = false, recoveryFrames = 0, previousNative, previousLive, firstClipMismatch
  for (const [tick, row] of frames.entries()) {
    assert.equal(row.tick, tick)
    assert.deepEqual(row.input, header.tape.frames[tick], 'Native recording has different delivered input')
    const stockAir = row.movementMode === 'Falling'
    assert(stockAir || row.movementMode === 'Walking', 'This proof only covers a flat floor')
    if (stockAir) beganAir = true
    const stage = stockAir ? 'airborne' : wasAir || beganAir && recoveryFrames < 18 ? 'landing' : beganAir ? 'recovery' : 'before'
    if (beganAir && !stockAir) recoveryFrames++
    wasAir = stockAir
    const decision = live.step({...row.input, cameraYaw: row.input.cameraYawDegrees * radians}, row.dt)
    assert.equal(live.airState.airborne, stockAir, 'Stock and live movement modes diverged at frame ' + tick)
    const native = player(row)
    assert(native?.asset, 'No active native Blend Stack player at frame ' + tick)
    const clip = native.asset.split('.').at(-1)
    const metrics = groups[stage]
    metrics.frames++
    const matched = live.clip === clip
    if (matched) {
      metrics.clipMatches++
      const error = Math.abs(live.phase - native.phaseSec)
      const phase = native.loop ? Math.min(error, Math.abs(native.durationSec - error)) : error
      metrics.maxPhase = Math.max(metrics.maxPhase, phase)
    } else {
      firstClipMismatch ??= {tick, stage, native: clip, live: live.clip}
    }
    if (clip !== previousNative || live.clip !== previousLive) {
      switches.push({tick, stage, native: clip, live: live.clip, nativePhase: native.phaseSec, phase: live.phase,
        state: decision.state, table: decision.selection?.table?.split(':').at(-1), cost: decision.selection?.cost})
    }
    previousNative = clip
    previousLive = live.clip
    metrics.motorCm = Math.max(metrics.motorCm, Math.hypot(
      row.capsule[1] - origin[1] - centimetres * live.state[0],
      row.capsule[0] - origin[0] - centimetres * live.state[1],
      row.capsule[2] - floor - centimetres * live.airState.height))
    for (const [i, {name}] of live.joints.entries()) {
      const native = row.joints[name], joint = 7 + i * 3
      assert(native, 'Unrecorded native bone ' + name)
      const error = Math.hypot(
        native[1] - origin[1] - centimetres * live.state[joint],
        native[2] - floor - centimetres * live.state[joint + 1],
        native[0] - origin[0] - centimetres * live.state[joint + 2])
      const bone = metrics.bones[name]
      bone.squaredCm += error ** 2
      const {orientations} = live, q = i * 4
      const rotationDot = native[4] * orientations[q] + native[5] * orientations[q + 1] +
        native[3] * orientations[q + 2] + native[6] * orientations[q + 3]
      bone.maxRotationDeg = Math.max(bone.maxRotationDeg, 2 * Math.acos(Math.min(1, Math.abs(rotationDot))) / radians)
      if (error > bone.maxCm) {
        bone.maxCm = error
        bone.maxTick = tick
      }
    }
  }
  const all = Object.fromEntries(Object.entries(groups).map(([stage, {bones, ...metrics}]) => [stage, {
    ...metrics, joints: Object.fromEntries(Object.entries(bones).map(([name, {squaredCm, ...bone}]) =>
      [name, {...bone, rmsCm: metrics.frames ? Math.sqrt(squaredCm / metrics.frames) : 0}]))
  }]))
  const pass = Object.values(all).every(group => group.frames === group.clipMatches && group.maxPhase <= 1 / 60 &&
    group.motorCm <= 1 && Object.entries(group.joints).every(([name, bone]) => !focus.has(name) || bone.maxCm <= 3.5))
  return {tape: header.tape.name, pawn: header.pawn, boot, pass, firstClipMismatch, switches, groups: all}
}

const reports = []
for (const path of paths) {
  const report = await compare(path)
  reports.push(report)
  console.log(JSON.stringify({tape: report.tape, pass: report.pass, firstClipMismatch: report.firstClipMismatch,
    air: report.switches.filter(row => row.stage === 'airborne' || row.stage === 'landing').slice(0, 7)}))
}
const output = value('--out')
if (output) await writeFile(output, JSON.stringify(reports, null, 2))
if (args.includes('--verify') && reports.some(report => !report.pass)) process.exitCode = 1
