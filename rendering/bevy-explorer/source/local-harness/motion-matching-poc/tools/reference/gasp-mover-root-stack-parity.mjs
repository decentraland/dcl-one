import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspMoverGroundDrive} from '../../references/gasp-mover/ground.ts'
import {createGaspPlanarRootMotionStack, createGaspRootMotionTracks} from '../../references/gasp-mover/root-motion.ts'

const args = process.argv.slice(2)
const [clipBank, timings, ...files] = args.filter(arg => arg !== '--strict')
assert(clipBank && timings && files.length, 'Pass clip bank directory, root track directory, and native detailed Blend Stack captures')
const [manifest, metadata, binary] = await Promise.all([
  readFile(join(clipBank, 'clips.json'), 'utf8').then(JSON.parse),
  readFile(join(timings, 'clip-timing.json'), 'utf8').then(JSON.parse),
  readFile(join(timings, 'root-tracks.bin')),
])
const tracks = createGaspRootMotionTracks(manifest, metadata, binary)
const radians = Math.PI / 180
const wrap = angle => Math.atan2(Math.sin(angle), Math.cos(angle))
const yaw = q => 2 * Math.atan2(q[5], q[6])
let failed = false

for (const file of files) {
  const rows = (await readFile(file, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const header = rows.shift(), complete = rows.pop()
  assert.equal(header.type, 'header')
  assert.equal(complete.type, 'complete')
  assert.equal(complete.frames, rows.length)
  const drive = createGaspMoverGroundDrive(header.tape.keys?.walkToggle ? 'requested-gait' : 'physical-key')
  const root = createGaspPlanarRootMotionStack(tracks)
  const first = rows[0], predicted = new Float64Array(48)
  drive.reset(first.actor[1] / 100, first.actor[0] / 100, yaw(first.actor), 0)
  root.reset(first.meshWorld[0], first.meshWorld[1], yaw(first.meshWorld))
  let prior = [], sum = 0, peak = {headingDeg: 0, tick: 0}, firstExceedance
  let boneWeightedLayers = 0
  for (const row of rows) {
    drive.step({...row.input, cameraYaw: row.input.cameraYawDegrees * radians}, row.dt)
    drive.predictTrajectory(predicted)
    const sample = (seconds, axis, angular = false) => {
      const time = Math.max(0, Math.min(15, (seconds - row.dt) * 10))
      const lower = Math.floor(time), upper = Math.min(15, lower + 1)
      const start = predicted[lower * 3 + axis], difference = predicted[upper * 3 + axis] - start
      return start + (time - lower) * (angular ? wrap(difference) : difference)
    }
    const players = row.blendStackSources?.find(x => x.role === 'main')?.nodes?.find(x => x.kind === 'AnimNode_BlendStack')?.players ?? []
    const rootPlayers = row.animationRoot?.stacks?.find(x => x.ref === 'AnimGraphNode_BlendStack')?.players
    const used = new Set()
    const layers = players.map(player => {
      const observed = rootPlayers?.find(p => p.asset === player.asset && p.phaseSec === player.phaseSec)
      const slot = observed?.poseLinkIndex
      const old = prior.find(layer => layer.asset === player.asset && layer.slot === slot && !used.has(layer))
      if (old) used.add(old)
      const layer = old ?? {asset: player.asset}
      const rootAlpha = observed?.rootBlendAlpha ?? player.boneBlendWeights?.[0]
      boneWeightedLayers += Number(rootAlpha !== undefined)
      const steeringRef = slot === undefined || slot < 0 ? undefined : 'AnimGraphNode_Steering' + (slot === 0 ? '' : '_' + (2 * slot))
      const steering = row.animationRoot?.steeringNodes?.find(node => node.ref === steeringRef && node.asset === player.asset)
      Object.assign(layer, {slot, phase: steering?.CurrentAnimAssetTime ?? old?.phase ?? Math.max(0, player.phaseSec - row.dt * player.rate),
        nextPhase: player.phaseSec, clipSeconds: player.durationSec, rate: player.rate, mirror: player.mirror, loop: player.loop,
        elapsed: rootAlpha ?? player.blendInWeight, delay: player.activationTime ?? 0, seconds: 1, curve: 'linear'})
      return layer
    })
    root.begin(layers)
    for (const layer of layers) layer.phase = layer.nextPhase
    const moving = (drive.command.moveX !== 0 || drive.command.moveZ !== 0) &&
      Math.max(Math.abs(sample(.9, 0) - sample(1, 0)), Math.abs(sample(.9, 1) - sample(1, 1))) > .01
    const calculated = root.step(layers, {componentX: row.meshWorld[0], componentY: row.meshWorld[1], componentYaw: yaw(row.meshWorld),
      dt: row.dt, moving, facingAt: seconds => sample(seconds, 2, true) - Math.PI / 2})
    const error = Math.abs(wrap(calculated.yaw - yaw(row.joints.root))) / radians
    if (error > peak.headingDeg) peak = {headingDeg: error, tick: row.tick}
    if (error > .1 && !firstExceedance) firstExceedance = {headingDeg: error, tick: row.tick}
    sum += error ** 2
    prior = layers
  }
  console.log(JSON.stringify({scenario: header.tape.name, input: 'native asset, phase, and blend weights', samples: rows.length, boneWeightedLayers,
    rootHeadingRmsDeg: Math.sqrt(sum / rows.length), peak, firstExceedance}))
  failed ||= Boolean(firstExceedance)
}
if (args.includes('--strict') && failed) process.exitCode = 1
