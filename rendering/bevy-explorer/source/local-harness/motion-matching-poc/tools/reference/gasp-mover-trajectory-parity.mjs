import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createGaspMoverGroundDrive} from '../../references/gasp-mover/ground.ts'

const radians = Math.PI / 180
const cm = .01
const historyCount = 15
const predictionCount = 15
const readRows = async file => (await readFile(file, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))

const [tracePath, queryPath, ...args] = process.argv.slice(2)
const bootFrameArg = args.find(arg => arg.startsWith('--trace-time-offset-frames='))
const traceTimeOffset = Number(bootFrameArg?.split('=')[1])
assert(tracePath && queryPath && Number.isInteger(traceTimeOffset),
  'Pass native motor trace, same-tape Pose Search query capture, and --trace-time-offset-frames=N')

const [traceRecords, queryRecords] = await Promise.all([readRows(tracePath), readRows(queryPath)])
const header = traceRecords.shift(), complete = traceRecords.pop()
assert.equal(header.type, 'header')
assert.equal(complete.type, 'complete')
assert.equal(complete.frames, traceRecords.length)
const queries = new Map()
for (const row of queryRecords) {
  if (!row.query) continue
  const future = row.histories?.[0]?.trajectory?.slice(historyCount)
  assert.equal(future?.length, predictionCount + 1, 'Expected the stock ABP predictor trajectory')
  const tick = Math.round(row.time * header.fps) - traceTimeOffset
  assert(tick >= 0 && tick < traceRecords.length, 'Query changed capture clock or scenario')
  const forTick = queries.get(tick) ?? []
  forTick.push(future)
  queries.set(tick, forTick)
}
assert(queries.size > 0, 'No native Motion Matching search dispatches')

const drive = createGaspMoverGroundDrive(header.tape.keys?.walkToggle ? 'requested-gait' : 'physical-key')
const first = traceRecords[0].motor.sync.MoverDefaultSyncState
const cameraYaw = traceRecords[0].motor.consumed.CharacterDefaultInputs.ControlRotation[2] * radians
drive.reset(first.Location[1] * cm, first.Location[0] * cm, first.Orientation[2] * radians, cameraYaw)
const out = new Float64Array(3 * (predictionCount + 1))
const peaks = {positionM: 0, headingDeg: 0}
let samples = 0, dispatches = 0
for (const row of traceRecords) {
  const {forward, right, walk, sprint, cameraYawDegrees} = row.input
  const state = drive.step({forward, right, walk, sprint, cameraYaw: cameraYawDegrees * radians}, row.dt)
  const nativePredictions = queries.get(row.tick)
  if (!nativePredictions) continue
  const snapshot = {...state}
  drive.predictTrajectory(out)
  assert.deepEqual(state, snapshot, 'Trajectory generation changed live motor state')
  for (const future of nativePredictions) {
    dispatches++
    for (const [i, sample] of future.entries()) {
      const positionM = Math.hypot(out[3 * i] - sample[1] * cm, out[3 * i + 1] - sample[0] * cm)
      const visualYaw = 2 * Math.atan2(sample[5], sample[6])
      const delta = out[3 * i + 2] - visualYaw - Math.PI / 2
      const headingDeg = Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) / radians
      peaks.positionM = Math.max(peaks.positionM, positionM)
      peaks.headingDeg = Math.max(peaks.headingDeg, headingDeg)
      samples++
    }
  }
}
console.log(JSON.stringify({scenario: header.tape.name, dispatches, samples, peaks}))
assert(peaks.positionM < .0001 && peaks.headingDeg < .01, 'Predicted trajectory exceeded ground parity tolerances')
