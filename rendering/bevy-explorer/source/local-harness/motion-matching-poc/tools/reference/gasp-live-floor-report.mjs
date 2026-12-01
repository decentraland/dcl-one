import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {engineTrack,measureGround} from './ground-motion-report.mjs'
import {groundFootSupport} from './ground-foot-support.mjs'

const [scenarioFile,nativeFile,engineFile,...options]=process.argv.slice(2)
assert(engineFile,'Pass the fixed-input case, native GASP NDJSON, and the captured Bevy JSONL')
const json=async path=>JSON.parse(await readFile(path,'utf8'))
const lines=async path=>(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const [scenario,native,engine,worker,right]=await Promise.all([
  json(scenarioFile),lines(nativeFile),lines(engineFile),json(engineFile.replace(/\.jsonl$/,'.worker.json')),
  json(engineFile.replace(/\.jsonl$/,'.right-rig.json')),
])
assert.equal(native[0].tape.name,scenario.id)
const toes=['ball_l','ball_r']
const warmup=scenario.settle, degrees=180/Math.PI
const source=native.filter(row=>row.type==='frame' && row.time>=warmup-1e-6)
const spawn=source[0].actor
const expected=source.map(row=>({
  t:row.time-warmup,x:(row.actor[1]-spawn[1])*.01,z:(row.actor[0]-spawn[0])*.01,
  vx:row.velocity[1]*.01,vz:row.velocity[0]*.01,yaw:2*Math.atan2(row.actor[5],row.actor[6])*degrees,
  floor:(row.actor[2]-row.capsuleHalfHeight)*.01,
  ...Object.fromEntries(toes.map(toe=>[toe,{x:(row.joints[toe][1]-spawn[1])*.01,
    y:row.joints[toe][2]*.01,z:(row.joints[toe][0]-spawn[0])*.01}])),
}))
const engineFrames=engine.filter(row=>row.type==='frame')
const timeByFrame=new Map(engineFrames.map(row=>[row.extra?.engine_frame,row.t]))
const observed=new Map(worker.map(row=>[row[1],{
  t:row[16]===undefined?(row[1]-1)/scenario.fps:timeByFrame.get(row[16]),
  x:row[10],z:row[11],vx:row[12],vz:row[13],yaw:row[9]*degrees,
}]).filter(([,row])=>Number.isFinite(row.t)&&row.t<=expected[expected.length-1].t))
const physical=engineTrack(engine[0],engineFrames,scenario).track
const solved=[...observed.values()]
const capsule=measureGround(expected,physical)
const sourceMannequin=measureGround(expected,solved)
let solverToCapsule, capsuleLead
if (worker.some(row=>row[16]!==undefined)) {
  const capsuleByTime=new Map(physical.map(row=>[row.t,row]))
  const paired=solved.map(row=>capsuleByTime.get(row.t))
  assert(paired.every(Boolean),'Stamped solver updates lack matching capsule snapshots')
  solverToCapsule=measureGround(solved,paired)
  let total=0,moving=0,ahead=0
  for (const [i,row] of solved.entries()) {
    const speed=Math.hypot(row.vx,row.vz)
    if(speed<=1)continue
    const separation=((paired[i].x-row.x)*row.vx+(paired[i].z-row.z)*row.vz)/speed
    total+=separation
    moving++
    if(separation>0)ahead++
  }
  if(moving)capsuleLead={samples:moving,ahead,meanMetres:total/moving}
}
const rig = new Map()
for (const packet of right) {
  const movement=observed.get(packet.tick)
  if (!movement) continue
  const sample=rig.get(packet.tick)??{...movement,lane:packet.lane,player:packet.player,bones:new Set(),total:packet.total}
  assert.equal(sample.total,packet.total,'Inconsistent right-rig joint inventory')
  for (const [bone,x,y,z] of packet.joints) {
    sample.bones.add(bone)
    if(toes.includes(bone))sample[bone]={x:movement.x+x,y,z:movement.z+z}
  }
  rig.set(packet.tick,sample)
}
const sampled = [...rig.values()].filter(row=>row.total===93 && row.bones.size===row.total && toes.every(toe=>row[toe]))
const laneSamples=sampled.filter(row=>row.lane && row.player)
let laneAnchorError,laneStartDistance,laneMaxDistance
if(laneSamples.length){
  const origin=[laneSamples[0].lane[0]-laneSamples[0].x,laneSamples[0].lane[2]-laneSamples[0].z]
  laneAnchorError=Math.max(...laneSamples.map(row=>Math.hypot(row.lane[0]-row.x-origin[0], row.lane[2]-row.z-origin[1])))
  const separation=row=>Math.hypot(row.lane[0]-row.player[0],row.lane[2]-row.player[2])
  laneStartDistance=separation(laneSamples[0])
  laneMaxDistance=Math.max(...laneSamples.map(separation))
  assert(laneAnchorError<1e-4,'Rendered right rig is following something other than its own world path')
}
assert(sampled.length>10)
const comparable=[]
let directFootFrames=0
const epsilon=1e-6
for(let i=0,cursor=0;i<expected.length;i++){
  const {t}=expected[i]
  while(cursor+1<sampled.length && sampled[cursor+1].t<=t+epsilon)cursor++
  const a=sampled[cursor],b=sampled[Math.min(cursor+1,sampled.length-1)]
  if(Math.abs(t-a.t)<=epsilon){
    comparable.push([expected[i],a])
    directFootFrames++
    continue
  }
  if(t<a.t || t>b.t || b.t-a.t>3/scenario.fps+epsilon)continue
  const k=b.t>a.t?(t-a.t)/(b.t-a.t):0
  comparable.push([expected[i],Object.fromEntries(toes.map(toe=>[toe,Object.fromEntries(['x','z'].map(axis=>
    [axis,a[toe][axis]+(b[toe][axis]-a[toe][axis])*k]))]))])
}
const contiguous=[]
for(const sample of comparable){
  if(!contiguous.length || sample[0].t-contiguous[contiguous.length-1].at(-1)[0].t>1.5/scenario.fps)contiguous.push([])
  contiguous[contiguous.length-1].push(sample)
}
const support=contiguous.flatMap(segment=>segment.length>10?
  groundFootSupport(segment.map(pair=>pair[0]),segment.map(pair=>pair[1]),toes).intervals:[])
const worst=support.sort((a,b)=>b.error-a.error)[0]
const limit=engine[0].extra.dt_mode==='fixed'?.075:.12
const pass=laneSamples.length===sampled.length && Number.isFinite(laneAnchorError) && laneStartDistance<=1.1 &&
  capsule.span>=.97 && sourceMannequin.span>=.97 && capsule.positionMax<=limit && sourceMannequin.positionMax<=limit &&
  comparable.length>=expected.length*.8 && worst?.error<=.035
console.log(JSON.stringify({scenario:scenario.id,capsule,sourceMannequin,solverToCapsule,capsuleLead,
  laneSamples:laneSamples.length,laneAnchorError,laneStartDistance,laneMaxDistance,
  completeRigUpdates:sampled.length,incompleteRigUpdates:rig.size-sampled.length,directFootFrames,
  interpolatedFootFrames:comparable.length-directFootFrames,comparableFootFrames:comparable.length,
  supportWindows:support.length,worstSupport:worst,pass}))
if(options.includes('--verify')&&!pass)process.exitCode=1
