import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { readVoxellData } from './voxell-data.mjs'

const root=resolve(import.meta.dirname,'../..')
const output=await build({entryPoints:[resolve(root,'references/voxell.ts')],write:false,bundle:true,
  format:'esm',platform:'node',logLevel:'error'})
const { voxellPlayer }=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
const database=await readVoxellData(root)
const capture = process.argv[2] ?? resolve(root,'.local/voxell-instrumented/trace.json')
const native=JSON.parse(await readFile(capture,'utf8')).frames
const scenario=process.argv[3] && JSON.parse(await readFile(process.argv[3],'utf8'))
const player=voxellPlayer(database)
// spawn_camera orbits at +30 degrees, with Bevy camera forward along local -Z.
// The pelvis has already turned slightly during the recorded one-second settle.
const heading=-150*Math.PI/180
// An actual low-FPS W→D edge gave the two leading trajectory candidates
// nearly equal scores. The native mannequin's hips bind breaks the tie.
const earlyTurn=voxellPlayer(database)
earlyTurn.reset(heading)
for(let i=0;i<60;i++)earlyTurn.step(0,0,false)
for(let i=0;i<59;i++)earlyTurn.step(Math.sin(heading),Math.cos(heading),true)
for(let i=0;i<35;i++)earlyTurn.step(-Math.cos(heading),Math.sin(heading),true)
assert.equal(earlyTurn.state[5],2)
assert(Math.abs(earlyTurn.clipTime-database.trajectory_data.config.interval_time)<.00001,
  'Voxell early right turn chose the wrong phase at tick 94')
player.reset(heading)
for(let i=0;i<Math.round((scenario?.settle ?? 1)*60);i++) player.step(0,0,false)
const samples=[]
const axis=[Math.sin(heading),Math.cos(heading)]
const before=player.state[0]*axis[0]+player.state[1]*axis[1]
let chunkMatches=0
let maxTravelError=0
let maxCandidates=0
const toeIndices=['Model_LeftToeBase','Model_RightToeBase'].map(name=>7+3*player.joints.findIndex(j=>j.name===name))
let toeError=0, forecastError=0, yawError=0,phaseError=0,rootError=0
for(let i=0;i<native.length;i++){
  const {fwd,pose_chunk,z,t}=native[i]
  const event=scenario?.events.findLast(e=>e.t<=t+.0001)
  const right=event?.right ?? 0
  const length=Math.hypot(fwd,right)||1
  player.step((axis[0]*fwd-axis[1]*right)/length,(axis[1]*fwd+axis[0]*right)/length,
    scenario ? Boolean(event?.sprint) : fwd!==0,true,true)
  if (player.posePreview) {
    assert.equal(player.posePreview.filter(p=>p.selected).length,1)
    assert(player.posePreview.every(p=>p.points.length===player.joints.length &&
      p.points.every(v=>Number.isFinite(v.x+v.y+v.z))))
  }
  if (native[i].trajectory) {
    const points=native[i].trajectory
    for (let j=0;j<5;j++) forecastError=Math.max(forecastError,Math.hypot(
      player.path[2*j]-points[j+2][0]+points[1][0],player.path[2*j+1]-points[j+2][1]+points[1][1]))
    for(const [side,key] of ['left_toe','right_toe'].entries()){
      const toe=native[i][key], p=toeIndices[side]
      toeError=Math.max(toeError,Math.hypot(...toe.map((v,k)=>v-player.state[p+k])))
    }
  }
  maxCandidates=Math.max(maxCandidates,player.candidates.length)
  assert(player.candidates.every(path=>path.length===10 && path.every(Number.isFinite)))
  const [x,v,, , ,clip]=player.state
  if(native[i].root)rootError=Math.max(rootError,Math.hypot(x-native[i].root[0],v-native[i].root[1]))
  const delta=player.state[2]-native[i].avatar_yaw*Math.PI/180
  yawError=Math.max(yawError,Math.abs(Math.atan2(Math.sin(delta),Math.cos(delta)))*180/Math.PI)
  // The native Last system records both cursors after animation advances them.
  if(clip===pose_chunk && native[i].sampled_time!==undefined)
    phaseError=Math.max(phaseError,Math.abs(player.clipTime-native[i].sampled_time))
  const travel=x*axis[0]+v*axis[1]-before
  maxTravelError=Math.max(maxTravelError,Math.abs(travel-(z-native[0].z)))
  if(i%20===0) samples.push([t,z,travel,pose_chunk,clip])
  if(pose_chunk===clip)chunkMatches++
}
console.log(JSON.stringify({scenario:scenario?.id,samples,chunkMatches,maxTravelError,maxCandidates,toeError,forecastError,
  rootError,yawError,phaseError,frames:native.length}))
assert(samples.every(row=>row.every(Number.isFinite)))
if (!scenario) {
  assert(samples.some(r=>r[0]<1.5&&r[2]>1))
  assert(samples.some(r=>r[0]>2.4&&r[2]<samples.find(v=>v[0]>1.55)[2]-.3))
}
if (!process.argv[2] || scenario) {
  assert.equal(chunkMatches, native.length)
  assert(maxTravelError < .001)
  assert(maxCandidates <= 4)
  assert(toeError < .005, 'World-space toe deviation exceeds 5 mm')
  assert(forecastError < .005, 'Trajectory deviation exceeds 5 mm')
  assert(rootError<.005 && yawError<.1 && phaseError<.001,'Root, heading or animation cursor diverged')
}
