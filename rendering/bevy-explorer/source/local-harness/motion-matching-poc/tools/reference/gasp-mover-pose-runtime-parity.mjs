import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspMoverGroundDrive} from '../../references/gasp-mover/ground.ts'
import {createGaspMoverPoseRuntime} from '../../references/gasp-mover/pose-runtime.ts'
import {poseRelativeTo} from '../../references/gasp-mover/pose-query.ts'
import {trajectoryYaw} from '../../references/gasp-mover/pose-history.ts'
import {compileGaspMoverChooser, readPoseBanks} from './gasp-mover-pose-chooser.mjs'

const flags = process.argv.slice(2)
const [clipTimingPath, ...prefixes] = flags.filter(value => !value.startsWith('--'))
const strict = flags.includes('--strict')
assert(clipTimingPath && prefixes.length, 'Pass the extracted native clip timings and trace prefixes')
const clips = JSON.parse(await readFile(clipTimingPath, 'utf8'))
const IDENTITY = [0, 0, 0, 0, 0, 0, 1]

async function ndjson(path) {
  return (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
}

function stack(row) {
  return row.blendStackSources?.find(source => source.role === 'main')?.nodes.find(node => node.kind === 'AnimNode_BlendStack')?.players ?? []
}

function curveAt(samples, phase) {
  if (!samples?.length) return 0
  const after = samples.findIndex(([time]) => time >= phase)
  if (after <= 0) return samples[after === 0 ? 0 : samples.length - 1][1]
  const a = samples[after - 1], b = samples[after]
  return a[1] + (b[1] - a[1]) * (phase - a[0]) / (b[0] - a[0])
}

function feedback(row) {
  const players = stack(row)
  return {
    bone: name => row.joints[name] ? poseRelativeTo(row.joints[name], row.meshWorld) : IDENTITY,
    curve: name => {
      if (name !== 'Phase') return 0
      let value = 0, residual = 1
      for (const [i, player] of players.entries()) {
        const weight = i === players.length - 1 ? residual : (player.boneBlendWeights?.[0] ?? player.blendInWeight) * residual
        value += weight * curveAt(clips[player.asset]?.phaseCurve, player.phaseSec)
        residual -= weight
      }
      return value
    }
  }
}

for (const prefix of prefixes) {
  const dir = prefix + '.index'
  const banks = await readPoseBanks(dir)
  const data = await compileGaspMoverChooser(dir, banks)
  const tags = new Map(data.tables.flatMap(table => table.rows).filter(row => row.path).map(row => [row.path, row.settings?.tags]))
  const tables = JSON.parse(await readFile(join(dir, 'mover-chooser.json'), 'utf8')).tables
  const rootId = tables.find(table => table.path === data.root)?.objectId
  assert(rootId)
  const [header, ...records] = await ndjson(prefix + '.ndjson')
  const rows = records.filter(row => row.type === 'frame')
  const evaluations = (await ndjson(prefix + '.queries.ndjson')).filter(row => row.type === 'chooser' && row.chooserId === rootId && row.rows[0] >= 0)
  const first = rows[0], radians = Math.PI / 180
  const offset = Math.round(((first.recordingTime ?? 61 / 60) - first.time) * 60)
  const byTick = new Map(evaluations.map(row => [Math.round(row.time * 60) - offset, row]))
  const drive = createGaspMoverGroundDrive(header.tape.keys?.walkToggle ? 'requested-gait' : 'physical-key')
  drive.reset(first.actor[1] / 100, first.actor[0] / 100, trajectoryYaw(first.actor), first.input.cameraYawDegrees * radians)
  const runtime = createGaspMoverPoseRuntime(data, banks, () => .5)
  let previous = first
  const previousRoot = trajectoryYaw(first.joints.root)
  const meshHeightCm = rows.at(-1).meshWorld[2]
  for (let i = 0; i <= offset; i++) {
    runtime.step(drive, {offsetRootYaw: previousRoot, dt: first.dt, meshHeightCm})
    runtime.recordPose(feedback(first), first.dt)
  }
  const misses = []
  const phaseMisses = []
  let expected = 0, actual = 0, matchedTicks = 0, matchedAssets = 0
  let maxPhaseError = 0
  for (const row of rows) {
    const {forward, right, walk, sprint, cameraYawDegrees} = row.input
    drive.step({forward, right, walk, sprint, cameraYaw: cameraYawDegrees * radians}, row.dt)
    const [active] = stack(previous)
    const playing = active && {loop: active.loop, phaseSeconds: active.phaseSec, durationSeconds: active.durationSec,
      reselect: false, preferLoop: false, turnInPlaceSteering: 0, tags: tags.get(active.asset)}
    const result = runtime.step(drive, {offsetRootYaw: trajectoryYaw(previous.joints.root), playing, dt: row.dt, meshHeightCm})
    const native = byTick.get(row.tick)
    if (native) expected++
    if (result.selection) actual++
    if (result.selection && native) {
      matchedTicks++
      const expectedPlayer = stack(row)[0]
      const expectedPath = expectedPlayer?.asset
      if (result.selection.path === expectedPath) {
        matchedAssets++
        const beforeFirstAdvance = expectedPlayer.phaseSec - row.dt * expectedPlayer.rate
        const phaseError = Math.abs(result.selection.phaseSeconds - beforeFirstAdvance)
        maxPhaseError = Math.max(maxPhaseError, phaseError)
        if (phaseError > .0001) phaseMisses.push({tick:row.tick, asset:expectedPath.split('.').at(-1),
          expected:beforeFirstAdvance, actual:result.selection.phaseSeconds, cost:result.selection.cost})
      }
      else misses.push({tick: row.tick, state: result.state, expected: expectedPath?.split('.').at(-1),
        got: result.selection.path.split('.').at(-1)})
    } else if (result.selection || native) {
      misses.push({tick: row.tick, state: result.state, active: row.animationState?.StateName,
        expected: native && stack(row)[0]?.asset.split('.').at(-1), got: result.selection?.path.split('.').at(-1)})
    }
    runtime.recordPose(feedback(row), row.dt)
    previous = row
  }
  console.log(JSON.stringify({prefix, expected, actual, matchedTicks, matchedAssets, maxPhaseError, phaseMisses, misses}))
  if (strict) {
    assert.equal(expected, matchedTicks, 'Live state-machine missed native command ticks')
    assert.equal(actual, matchedTicks, 'Live state-machine dispatched unexpected commands')
    assert.equal(matchedAssets, matchedTicks, 'Live state-machine selected different animation assets')
    assert.equal(phaseMisses.length, 0, 'Live pose search selected different native source phases. Use a probe capture with authored bone blend weights.')
  }
}
