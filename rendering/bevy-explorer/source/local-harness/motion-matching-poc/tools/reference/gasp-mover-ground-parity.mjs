import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createGaspMoverGroundDrive, createGaspMoverGroundIntent} from '../../references/gasp-mover/ground.ts'

const walkingClass = '/Game/Blueprints/MovementModes/BP_MovementMode_Walking.BP_MovementMode_Walking_C'
const radians = Math.PI / 180
const cm = .01
const fields = {
  gait: 'Gait_5_13BB29FB446593C2412547A541C4C00B',
  rotationOffset: 'RotationOffset_14_9438753848B6A37A4F76569318195C60',
  controlRotationRate: 'ControlRotationRate_29_A6F8894147153250CDA5C889CD9DB171',
  mode: 'RotationMode_11_A4BE1D7943913AA41D3A5BB9A6A7B0A9',
  crouch: 'WantsToCrouch_28_911DFFDE4A6B03A7346BE8A33869E3D6'
}

function angleDistance(a, b) {
  return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))) / radians
}

function readGroundCommand(row) {
  const consumed = row.motor.consumed.CharacterDefaultInputs
  const custom = row.motor.consumed.MoverUserDefinedDataStruct?.S_MoverCustomInputs
  assert(custom && Number.isFinite(custom[fields.controlRotationRate]), 'The native capture must include the consumed Blueprint fields')
  assert.equal(consumed.MoveInputType, 'DirectionalIntent')
  assert(!consumed.bUsingMovementBase)
  assert.equal(custom[fields.mode], 0, 'Expected default velocity-facing rotation mode')
  assert(!custom[fields.crouch], 'Crouch is outside the flat locomotion comparison')
  const [moveZ, moveX] = consumed.MoveInput
  const [facingZ, facingX] = consumed.OrientationIntent
  return {moveX, moveZ, facingX, facingZ, gait: custom[fields.gait],
    rotationOffset: custom[fields.rotationOffset], controlRotationRate: custom[fields.controlRotationRate]}
}

function readPlayerControl(row) {
  const {forward, right, walk, sprint, cameraYawDegrees} = row.input
  return {forward, right, walk, sprint, cameraYaw: cameraYawDegrees * radians}
}

function measure(rows, verification, walkControl) {
  const drive = createGaspMoverGroundDrive(walkControl), intent = createGaspMoverGroundIntent(walkControl)
  const first = rows[0].motor.sync.MoverDefaultSyncState
  assert(Math.hypot(...first.Velocity) < .001, 'Trace must begin stationary')
  const yaw = first.Orientation[2] * radians
  const cameraYaw = rows[0].motor.consumed.CharacterDefaultInputs.ControlRotation[2] * radians
  drive.reset(first.Location[1] * cm, first.Location[0] * cm, yaw, cameraYaw)
  if (verification === 'raw-input') drive.step(readPlayerControl(rows[0]), rows[0].dt)
  intent.reset(yaw, cameraYaw)
  intent.read(readPlayerControl(rows[0]), rows[0].dt)
  const metrics = {positionM: 0, speedVectorMps: 0, facingDeg: 0, angularSpeedDeg: 0}
  const gates = {positionM: .0001, speedVectorMps: .001, facingDeg: .01, angularSpeedDeg: .1}
  const peaks = Object.fromEntries(Object.keys(metrics).map(name => [name, {error: 0, tick: 0}]))
  const consumedInputPeaks = Object.fromEntries(['moveX', 'moveZ', 'facingX', 'facingZ', 'gait', 'rotationOffset', 'controlRotationRate'].map(name => [name, {error: 0, tick: 0}]))
  const firstExceedance = {}
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i], native = row.motor
    assert.equal(native.class, walkingClass, `Unexpected movement mode on tick ${row.tick}`)
    assert.equal(row.tick, rows[i - 1].tick + 1, 'Trace has a missing render tick')
    assert(Number.isFinite(native.stepMs) && native.stepMs > 0, 'Capture real motor.stepMs')
    assert(native.simulationTimeMs > rows[i - 1].motor.simulationTimeMs, 'Expected one native simulation step per tape row')
    const dt = Math.fround(native.stepMs * Math.fround(.001))
    const observed = native.sync.MoverDefaultSyncState
    const reference = readGroundCommand(row)
    const derived = intent.read(readPlayerControl(row), row.dt)
    for (const name of Object.keys(consumedInputPeaks)) {
      const error = Math.abs(derived[name] - reference[name])
      if (error > consumedInputPeaks[name].error) consumedInputPeaks[name] = {error, tick: row.tick}
    }
    const sdk = verification === 'raw-input' ? drive.step(readPlayerControl(row), row.dt)
      : drive.stepConsumed(verification === 'consumed-input' ? reference : derived, dt)
    const observedError = {
      positionM: Math.hypot(sdk.x - observed.Location[1] * cm, sdk.z - observed.Location[0] * cm),
      speedVectorMps: Math.hypot(sdk.vx - observed.Velocity[1] * cm, sdk.vz - observed.Velocity[0] * cm),
      facingDeg: angleDistance(sdk.yaw, observed.Orientation[2] * radians),
      angularSpeedDeg: Math.abs(sdk.angularVelocity / radians - observed.AngularVelocityDegrees[2])
    }
    for (const [name, value] of Object.entries(observedError)) {
      metrics[name] += value ** 2
      if (value > peaks[name].error) peaks[name] = {error: value, tick: row.tick}
      if (value > gates[name] && !firstExceedance[name]) firstExceedance[name] = {tick: row.tick, error: value}
    }
  }
  return {rms: Object.fromEntries(Object.entries(metrics).map(([name, value]) => [name, Math.sqrt(value / (rows.length - 1))])),
    peaks, firstExceedance, ...(verification !== 'consumed-input' ? {consumedInputPeaks} : {})}
}

const flags = process.argv.slice(2)
const traces = flags.filter(arg => !arg.startsWith('--'))
assert(traces.length, 'Pass one or more complete stock GASP Mover motor-probe NDJSON files')
let failed = false
for (const trace of traces) {
  const records = (await readFile(trace, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const header = records.shift(), complete = records.pop()
  assert.equal(header.type, 'header')
  assert.equal(complete.type, 'complete')
  assert.equal(complete.frames, records.length)
  const start = records.findIndex(row => row.motor?.class === walkingClass && row.motor.sync.SmoothWalkingState && row.motor.consumed.CharacterDefaultInputs)
  assert(start >= 0, 'No native Smooth Walking ticks with a resolved input command')
  const rows = records.slice(start)
  const walkControl = header.tape.keys?.walkToggle ? 'requested-gait' : 'physical-key'
  for (const verification of ['consumed-input', 'raw-input with native dt', 'raw-input']) {
    const result = measure(rows, verification, walkControl)
    failed ||= Object.keys(result.firstExceedance).length > 0
    console.log(JSON.stringify({scenario: header.tape.name, steps: rows.length - 1, verification, walkControl, ...result}))
  }
}
if (flags.includes('--strict') && failed) process.exitCode = 1
