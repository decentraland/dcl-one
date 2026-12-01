import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspTraversalMotion} from '../../references/gasp-mover/traversal-motion.ts'

const [directory,tracePath,...options]=process.argv.slice(2)
assert(directory&&tracePath,'Pass a stock montage export and a positioned native stock Mover trace')
const json=async name=>JSON.parse(await readFile(join(directory,name),'utf8'))
const [metadata,timing,library,clips,roots,trace]=await Promise.all([
  json('montages.json'),json('clip-timing.json'),json('clips.json'),
  readFile(join(directory,'clips.bin')),readFile(join(directory,'root-tracks.bin')),readFile(tracePath,'utf8'),
])
const yaw=pose=>Math.atan2(2*(pose[6]*pose[5]+pose[3]*pose[4]),1-2*(pose[4]**2+pose[5]**2))
const capsule=pose=>({x:pose[0],y:pose[1],z:pose[2],yaw:yaw(pose)})
const [header,...frames]=trace.trim().split(/\r?\n/).map(line=>JSON.parse(line))
assert.equal(header.movement,'Mover')
assert(header.tape?.spawn)
assert.equal(frames.pop().type,'complete')
const start=frames.findIndex(frame=>frame.activeMontage&&frame.warpTargets)
assert(start>=0&&frames[start+1].movementMode==='Traversing','Missing measured positive traversal and warp anchors')
const first=frames[start],montage=metadata.montages.find(entry=>entry.montage===first.activeMontage.asset)
assert(montage,'The source montage has not been exported')
const motion=createGaspTraversalMotion(library,clips,timing,roots,montage)
const end=frames.findIndex((frame,i)=>i>start&&frame.movementMode!=='Traversing')
assert(end>start+1,'Expected the traversal to end in a measured movement mode')
const slot=frames.slice(start+1,end)
assert(slot.length>1&&slot[0].tick===first.tick+1)
const blendOut=montage.notifies.find(notify=>notify.name==='BP_NotifyState_TraversalBlendOut_C')
assert(blendOut,'Missing authored traversal blend out')

// Visual Montage and Mover layered-motion clocks sample different durations.
// The first native layered-move range records the gameplay-selected start.
const log=await readFile(tracePath.replace(/\.ndjson$/,'.log'),'utf8')
const byStep=new Map()
for(const match of log.matchAll(/AnimRootMotion(?:_SimDriven)?\. SimF (\d+)[^\r\n]*?\(dt ([\d.]+)\) Range \[([\d.]+), ([\d.]+)\]/g)){
  const [,step,dt,from,to]=match
  byStep.set(Number(step),{dt:Number(dt),from:Number(from),to:Number(to)})
}
const matches=[...byStep.values()]
assert(matches.length>=slot.length,'Run the native capture with --traversal-warp-log')
let from=Math.round(first.activeMontage.phaseSec*header.fps-1)/header.fps
const selectedPhase=from
const weightedOffset=first.meshWorld[2]-first.actor[2]
const targets=Object.fromEntries(Object.entries(first.warpTargets).map(([name,value])=>[name,capsule(value)]))
const current=capsule(first.actor),out={...current}
let accumulated=0
const errors=[]
for(let i=0;i<slot.length;i++){
  const row=slot[i]
  const match=matches[i]
  const to=from+match.dt*first.activeMontage.playRate*montage.rate
  assert(Math.abs(match.from-from)<.00051&&Math.abs(match.to-to)<.00051,'Invalid native Mover montage clock')
  motion.step(current,targets,from,to,row.dt*first.activeMontage.playRate*montage.rate,weightedOffset,out)
  const [x,y,z]=row.actor
  const angle=Math.atan2(Math.sin(out.yaw-yaw(row.actor)),Math.cos(out.yaw-yaw(row.actor)))
  const error=Math.hypot(out.x-x,out.y-y,out.z-z)
  accumulated+=error**2
  errors.push({tick:row.tick,phase:to,error,angleDegrees:angle*180/Math.PI})
  Object.assign(current,out)
  from=to
}
const worst=errors.reduce((a,b)=>a.error>=b.error?a:b)
const report={scenario:header.tape.name,montage:montage.montage,clip:motion.asset,framesChecked:errors.length,
  selectedPhase,blendOutPhase:blendOut.start,warpTargets:Object.keys(targets),peakCm:worst.error,
  rmsCm:Math.sqrt(accumulated/errors.length),worst,peakYawDegrees:Math.max(...errors.map(row=>Math.abs(row.angleDegrees)))}
const depth=Number(options.find(option=>option.startsWith('--depth-cm='))?.slice(11))
if(Number.isFinite(depth)){
  assert(targets.FrontLedge&&targets.BackFloor&&motion.landingDistanceFromBackEdgeCm!==undefined,
    'Expected authored front and landing warp targets')
  const deltaX=targets.BackFloor.x-targets.FrontLedge.x
  const deltaY=targets.BackFloor.y-targets.FrontLedge.y
  const actual=Math.hypot(deltaX,deltaY)-depth
  const computed=motion.landingDistanceFromBackEdgeCm
  report.landingOffsetCm={actual,computed,error:Math.abs(actual-computed)}
}
console.log(JSON.stringify(report))
if(options.includes('--verify')){
  assert(report.peakCm<=1,'Traversal movement exceeded 1 cm on the native reference')
  assert(report.peakYawDegrees<=1,'Traversal yaw exceeded 1 degree on the native reference')
  if(report.landingOffsetCm)assert(report.landingOffsetCm.error<=.01,'Landing target distance differs from native')
}
