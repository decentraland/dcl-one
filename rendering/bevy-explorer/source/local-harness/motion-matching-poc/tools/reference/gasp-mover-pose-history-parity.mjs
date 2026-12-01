import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createGaspMoverGroundDrive} from '../../references/gasp-mover/ground.ts'
import {angleDelta, createGaspMoverPoseHistory, trajectoryYaw} from '../../references/gasp-mover/pose-history.ts'
import {gaspGroundAnimationFeatures} from '../../references/gasp-mover/pose-state.ts'
import {readPoseBanks} from './gasp-mover-pose-chooser.mjs'

const prefixes = process.argv.slice(2)
assert(prefixes.length, 'Pass a GASP Mover native trace prefix')

async function ndjson(path) {
  return (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
}

for (const prefix of prefixes) {
  const [header, ...records] = await ndjson(prefix + '.ndjson')
  const rows = records.filter(row => row.type === 'frame')
  const queries = (await ndjson(prefix + '.queries.ndjson')).filter(row => row.query)
  const banks = await readPoseBanks(prefix + '.index')
  const history = createGaspMoverPoseHistory(banks)
  const drive = createGaspMoverGroundDrive(header.tape.keys?.walkToggle ? 'requested-gait' : 'physical-key')
  const first = rows[0], radians = Math.PI / 180
  const tickOffset = Math.round(((first.recordingTime ?? 61 / 60) - first.time) * 60)
  drive.reset(first.actor[1] / 100, first.actor[0] / 100, trajectoryYaw(first.actor), first.input.cameraYawDegrees * radians)
  const meshHeight = rows.at(-1).meshWorld[2]
  for (let i = 0; i <= tickOffset; i++) history.step(drive, first.dt, meshHeight)

  const byTick = new Map(queries.map(query => [Math.round(query.time * 60) - tickOffset, query]))
  const measures = {pastCm: 0, predictedCm: 0, pastDegrees: 0, predictedDegrees: 0,
    sampleTime: 0, turnDegrees: 0, futureYawDegrees: 0, futureFacingDeltaDegrees: 0}
  let samples = 0, frameStates = 0, movingMatches = 0, gaitMatches = 0, circlingTime = 0
  let previousX = 0, previousZ = 0
  for (const [tick, row] of rows.entries()) {
    const {forward, right, walk, sprint, cameraYawDegrees} = row.input
    const {vx, vz} = drive.step({forward, right, walk, sprint, cameraYaw: cameraYawDegrees * radians}, row.dt)
    history.step(drive, row.dt, meshHeight)
    const query = byTick.get(tick)
    if (query) {
      const expected = query.histories[0].trajectory
      assert.equal(expected.length, history.trajectory.length)
      for (const [i, sample] of expected.entries()) {
        const current = history.trajectory[i]
        const position = Math.hypot(current[0] - sample[0], current[1] - sample[1], current[2] - sample[2])
        const facing = Math.abs(angleDelta(trajectoryYaw(current), trajectoryYaw(sample))) / radians
        const past = i < 15
        measures[past ? 'pastCm' : 'predictedCm'] = Math.max(position, measures[past ? 'pastCm' : 'predictedCm'])
        measures[past ? 'pastDegrees' : 'predictedDegrees'] = Math.max(facing, measures[past ? 'pastDegrees' : 'predictedDegrees'])
        measures.sampleTime = Math.max(measures.sampleTime, Math.abs(current[7] - sample[7]))
        samples++
      }
    }

    const observed = row.animationState
    if (observed) {
      const previous = rows[Math.max(0, tick - 1)].joints.root
      const features = gaspGroundAnimationFeatures({velocityX: vx, velocityZ: vz,
        gait: drive.command.gait, offsetRootYaw: trajectoryYaw(previous), trajectoryAt: history.sample, dt: row.dt},
      circlingTime, previousX, previousZ)
      circlingTime = features.circlingTime
      frameStates++
      movingMatches += Number(features.moving === (observed.MovementState === 1))
      gaitMatches += Number(features.gait === observed.Gait)
      if (features.moving) {
        measures.turnDegrees = Math.max(measures.turnDegrees, Math.abs(angleDelta(
          features.turnAngle * radians, observed.Trj_TurnAngle * radians)) / radians)
      }
      measures.futureYawDegrees = Math.max(measures.futureYawDegrees,
        Math.abs(angleDelta(features.futureYaw, observed.Trj_FutureFacing[2] * radians)) / radians)
      measures.futureFacingDeltaDegrees = Math.max(measures.futureFacingDeltaDegrees,
        Math.abs(features.futureFacingDelta - observed.FutureFacingDelta))
    }
    previousX = vx
    previousZ = vz
  }
  console.log(JSON.stringify({prefix, samples, frameStates, movingMatches, gaitMatches, measures}))
  assert(samples > 0, 'No native trajectory samples')
  assert(measures.predictedCm < .01 && measures.predictedDegrees < .01, 'Live predicted trajectory differs from UE')
  assert(measures.pastCm < .01 && measures.pastDegrees < .01, 'Live trajectory history differs from UE')
  assert(measures.sampleTime < .0001, 'Trajectory sample times differ from UE')
  assert.equal(movingMatches, frameStates, 'Movement state differs from the native animation graph')
  assert.equal(gaitMatches, frameStates, 'Gait differs from the native animation graph')
  assert(measures.turnDegrees < .01 && measures.futureYawDegrees < .01 &&
    measures.futureFacingDeltaDegrees < .01, 'Animation graph trajectory angles differ from UE')
}
