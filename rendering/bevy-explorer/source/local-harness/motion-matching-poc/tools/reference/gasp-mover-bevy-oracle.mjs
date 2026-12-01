import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {createGaspMoverGroundDrive} from '../../references/gasp-mover/ground.ts'

const [scenarioPath, tracePath, outputPath] = process.argv.slice(2)
assert(scenarioPath && tracePath && outputPath, 'Pass the scenario, complete Unreal motor trace, and output oracle')
const scenario = JSON.parse(await readFile(scenarioPath, 'utf8'))
const [header, ...records] = (await readFile(tracePath, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const footer = records.pop()
assert.equal(header.movement, 'Mover')
assert.equal(header.tape.name, scenario.id)
assert.equal(footer.frames, records.length)
const start = records.findIndex(row => row.motor?.sync?.MoverDefaultSyncState)
assert(start >= 0, 'Unreal record must have Mover sync telemetry')
const initial = records[start].motor.sync.MoverDefaultSyncState
const startTick = Math.round(scenario.settle * scenario.fps)
const degrees = 180 / Math.PI
const spawn = {x: initial.Location[1] / 100, z: initial.Location[0] / 100}
const drive = createGaspMoverGroundDrive()
drive.reset(spawn.x, spawn.z, initial.Orientation[2] / degrees, records[start].cameraYawDegrees / degrees)
const native = [], synthetic = []
for (const row of records.slice(start)) {
  const {forward, right, walk, sprint, cameraYawDegrees} = row.input
  const state = drive.step({forward, right, walk, sprint, cameraYaw: cameraYawDegrees / degrees}, row.dt)
  if (row.tick < startTick) continue
  const {Location, Velocity, Orientation} = row.motor.sync.MoverDefaultSyncState
  const t = (row.tick - startTick) / scenario.fps
  native.push({t,x:Location[1]/100-spawn.x,z:Location[0]/100-spawn.z,
    vx:Velocity[1]/100,vz:Velocity[0]/100,yaw:Orientation[2]})
  synthetic.push({t,x:state.x-spawn.x,z:state.z-spawn.z,vx:state.vx,vz:state.vz,yaw:state.yaw*degrees})
}
assert(native.length >= Math.floor(scenario.duration * scenario.fps))
await writeFile(outputPath, JSON.stringify({scenario:scenario.id, mode:'gasp-mover', clockHz:scenario.fps, native, synthetic}))
