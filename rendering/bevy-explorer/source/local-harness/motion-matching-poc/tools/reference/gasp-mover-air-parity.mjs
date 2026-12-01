import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {createGaspMoverGroundDrive} from '../../references/gasp-mover/ground.ts'

const stockMover = '/Game/Blueprints/SandboxCharacter_Mover.SandboxCharacter_Mover_C'
const cm = .01
const radians = Math.PI / 180
const rms = (sum, samples) => samples ? Math.sqrt(sum / samples) : 0

function metrics() {
  return {samples: 0, positionSquares: 0, velocitySquares: 0, yawSquares: 0,
    maxPositionM: 0, maxVelocityMps: 0, maxYawDegrees: 0, positionTick: -1}
}

function add(m, position, velocity, yaw, tick) {
  m.samples++
  m.positionSquares += position ** 2
  m.velocitySquares += velocity ** 2
  m.yawSquares += yaw ** 2
  if (position > m.maxPositionM) {
    m.maxPositionM = position
    m.positionTick = tick
  }
  m.maxVelocityMps = Math.max(m.maxVelocityMps, velocity)
  m.maxYawDegrees = Math.max(m.maxYawDegrees, yaw)
}

function summarize({positionSquares, velocitySquares, yawSquares, ...m}) {
  return {...m, rmsPositionM: rms(positionSquares, m.samples), rmsVelocityMps: rms(velocitySquares, m.samples),
    rmsYawDegrees: rms(yawSquares, m.samples), withinPositionCm: [6.5, 3, 1].filter(limit => 100 * m.maxPositionM <= limit)}
}

function yaw(q) {
  return Math.atan2(2 * (q[6] * q[5] + q[3] * q[4]), 1 - 2 * (q[4] ** 2 + q[5] ** 2))
}

async function compare(path, boot, settings) {
  const raw = await readFile(path)
  const all = raw.toString('utf8').trim().split(/\r?\n/).map(JSON.parse)
  const header = all[0], frames = all.filter(x => x.type === 'frame')
  assert.equal(header.pawn, stockMover, 'The fixture must come from the stock Mover pawn')
  assert.equal(header.movement, 'Mover')
  assert.equal(header.tape.frames.length, frames.length)
  assert.equal(all.at(-1).frames, frames.length)
  assert(Math.hypot(...frames[0].velocity) < .001, 'Initial pawn velocity must be zero')
  const start = frames[0].capsule ?? frames[0].actor
  const initialYaw = yaw(start)
  const drive = createGaspMoverGroundDrive(header.tape.literal ? 'physical-key' : 'requested-gait', {air: settings ?? true})
  const groups = {before: metrics(), airborne: metrics(), landing: metrics(), recovery: metrics(), all: metrics()}
  const jumpTicks = [], landTicks = [], expectedJumpTicks = [], expectedLandTicks = []
  let wasAir = false, beganAir = false
  drive.reset(0, 0, initialYaw, frames[0].input.cameraYawDegrees * radians, boot)
  for (const [i, row] of frames.entries()) {
    const {tick, input, dt, movementMode, velocity} = row
    assert.equal(tick, i, 'Fixture has a missing native render tick')
    assert.deepEqual(input, header.tape.frames[i], 'Fixture row does not match the delivered tape')
    assert(movementMode === 'Falling' || movementMode === 'Walking', 'This comparison covers a level floor')
    const isAir = movementMode === 'Falling'
    if (isAir && !wasAir) expectedJumpTicks.push(tick)
    if (!isAir && wasAir) expectedLandTicks.push(tick)
    if (isAir) beganAir = true
    const stage = isAir ? 'airborne' : wasAir ? 'landing' : beganAir ? 'recovery' : 'before'
    wasAir = isAir
    const state = drive.step({...input, cameraYaw: input.cameraYawDegrees * radians}, dt)
    const air = drive.airState
    if (air.jumped) jumpTicks.push(tick)
    if (air.landed) landTicks.push(tick)
    const capsule = row.capsule ?? row.actor
    const position = Math.hypot(state.x - cm * (capsule[1] - start[1]), air.height - cm * capsule[2],
      state.z - cm * (capsule[0] - start[0]))
    const speed = Math.hypot(state.vx - cm * velocity[1], air.vy - cm * velocity[2], state.vz - cm * velocity[0])
    const heading = state.yaw - yaw(capsule)
    const angle = Math.abs(Math.atan2(Math.sin(heading), Math.cos(heading))) / radians
    add(groups[stage], position, speed, angle, tick)
    add(groups.all, position, speed, angle, tick)
  }
  assert(expectedJumpTicks.length && expectedLandTicks.length, 'Fixture must cover takeoff and landing')
  assert.deepEqual(jumpTicks, expectedJumpTicks, 'Takeoff frame diverged')
  assert.deepEqual(landTicks, expectedLandTicks, 'Landing frame diverged')
  return {tape: header.tape.name, world: header.world, pawn: header.pawn, traceSha256: createHash('sha256').update(raw).digest('hex'),
    boot, jumpTicks, landTicks, ...Object.fromEntries(Object.entries(groups).map(([name, value]) => [name, summarize(value)]))}
}

const args = process.argv.slice(2)
const value = key => args.find(v => v.startsWith(key + '='))?.slice(key.length + 1)
const out = value('--out')
const settings = value('--settings') && JSON.parse(await readFile(value('--settings'), 'utf8'))
const boot = Number(value('--clock-boot') ?? 0)
const limit = Number(value('--max-position-cm') ?? 6.5)
const paths = args.filter(arg => !arg.startsWith('--'))
assert(paths.length, 'Pass matching stock Mover NDJSON fixtures')
const reports = []
for (const path of paths) {
  const report = await compare(path, boot, settings)
  reports.push(report)
  const max = group => (report[group].maxPositionM * 100).toFixed(4)
  console.log(`${report.tape}: takeoff ${report.jumpTicks}; land ${report.landTicks}; max cm air ${max('airborne')}, landing ${max('landing')}, full ${max('all')}`)
}
if (out) await writeFile(out, JSON.stringify(reports, null, 2))
if (args.includes('--check')) for (const report of reports) {
  assert(report.airborne.maxPositionM < .0001 && report.airborne.maxVelocityMps < .001,
    report.tape + ' airborne solver exceeds measurement tolerance')
  assert(report.all.maxPositionM <= cm * limit, report.tape + ' capsule exceeds requested maximum')
}
