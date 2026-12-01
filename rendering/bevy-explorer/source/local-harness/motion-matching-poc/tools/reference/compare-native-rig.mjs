import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { nativeRigUnity } from './native-rig-unity.mjs'

const [mode, input, checkout] = process.argv.slice(2)
assert(input?.endsWith('.jsonl'))
const json=async path=>JSON.parse(await readFile(path,'utf8'))
const lines=async path=>(await readFile(path,'utf8')).trim().split(/\r?\n/).map(line=>JSON.parse(line))
const stem=input.slice(0,-'.jsonl'.length)
const [header,...trace]=await lines(input)
const packets=await json(stem+'.worker.json')
let adapter
if(['carousel','emm','ponton'].includes(mode)) adapter=nativeRigUnity
else if(['simple','classic','learned','voxell'].includes(mode)){
  const {nativeRigCppVoxell}=await import('./native-rig-cpp-voxell.mjs')
  adapter=nativeRigCppVoxell
} else if(['sousa','orpan'].includes(mode)){
  const {nativeRigSousaOrpan}=await import('./native-rig-sousa-orpan.mjs')
  adapter=nativeRigSousaOrpan
} else if(mode==='o3de'){
  const {nativeRigO3de}=await import('./native-rig-o3de.mjs')
  adapter=nativeRigO3de
} else if(mode==='itsashn'){
  const {nativeRigItsAshn}=await import('./native-rig-itsashn.mjs')
  adapter=nativeRigItsAshn
}
assert(adapter,'No native right-rig adapter for '+mode)
const {dt,nativePath,replayPath,expected,jointName,input:inputAt,observed,environment,selectionKind}
  =await adapter(mode,input,header,packets,checkout)
const chunks=await json(stem+'.right-rig.json')
const recorded=new Map()
for (const chunk of chunks) {
  const sample=recorded.get(chunk.tick)??{...chunk,joints:new Array(chunk.total)}
  assert.equal(sample.total,chunk.total)
  for(const [i,joint] of chunk.joints.entries()) {
    const slot=chunk.first+i
    assert.equal(sample.joints[slot],undefined,'Duplicate right-rig joint')
    sample.joints[slot]=joint
  }
  recorded.set(chunk.tick,sample)
}
const angle=(a,b)=>{
  const dot=a.reduce((sum,v,i)=>sum+v*b[i],0)/(Math.hypot(...a)*Math.hypot(...b))
  return 2*Math.acos(Math.min(1,Math.abs(dot)))*180/Math.PI
}
const rms=values=>Math.sqrt(values.reduce((sum,v)=>sum+v*v,0)/values.length)
const stats=values=>({rms:rms(values),max:Math.max(...values)})
const result=[]
let deliveredTick=0, beforePose
for(const packet of packets) {
  const [,tick,steps,x,z,...controls]=packet
  assert.equal(deliveredTick+steps,tick,'Worker input missing')
  deliveredTick=tick
  const sample=recorded.get(tick)
  if(!sample)continue
  assert(sample.joints.filter(Boolean).length===sample.total,'Right rig packet is missing joints at tick '+tick)
  const original=expected(tick)
  const port=observed?.(sample,packet)??{root:sample.root.slice(0,2),yawRad:sample.root[2]}
  const nativeRoot=original.root, observedRoot=port.root
  const nativePose=original.selection, yawDelta=port.yawRad-original.yawRad
  assert.equal(sample.joints.length,original.joints.size,'Original model joint count differs')
  const joints=sample.joints.map(([name,...pose])=>{
    name=jointName(name)
    const ref=original.joints.get(name)
    assert(ref,'Unmapped native joint '+name)
    return {name,positionM:Math.hypot(...pose.slice(0,3).map((v,i)=>v-ref[i])),angleDeg:angle(pose.slice(3),ref.slice(3))}
  })
  const frame={tick,timeS:tick*dt,input:inputAt(controls,x,z),
    nativeSelection:nativePose,observedSelection:port.selection??sample.selection,
    nativeSourceClip:original.sourceClip??null,
    selectionJump:beforePose===undefined?null:nativePose-beforePose-steps,
    nativeContacts:original.contacts??null,
    rootM:Math.hypot(...observedRoot.map((v,i)=>v-nativeRoot[i])),
    headingDeg:Math.abs(Math.atan2(Math.sin(yawDelta),Math.cos(yawDelta)))*180/Math.PI,
    nativeRoot,observedRoot,joints}
  result.push(frame)
  beforePose=nativePose
}
assert(result.length>=packets.length*.98,'Missing displayed right-rig samples')
assert(result.length>0)
const reports=result.flatMap(row=>row.joints)
const byJoint=Object.fromEntries(Object.entries(Object.groupBy(reports,j=>j.name)).map(([name,rows])=>
  [name,{positionM:stats(rows.map(j=>j.positionM)),angleDeg:stats(rows.map(j=>j.angleDeg))}]))
const speeds=result.slice(1).map((frame,i)=>{
  const previous=result[i]
  const elapsed=(frame.tick-previous.tick)*dt
  const velocity=key=>frame[key].map((p,j)=>(p-previous[key][j])/elapsed)
  const source=velocity('nativeRoot'), port=velocity('observedRoot')
  return {source:Math.hypot(...source),port:Math.hypot(...port),
    error:Math.hypot(...port.map((v,j)=>v-source[j]))}
})
const endpoints=[]
let packetIndex=-1
for(const frame of trace.filter(row=>row.type==='frame')){
  const reply=frame.extra.stage?.reply?.relay?.b_put
  if(reply!==undefined) while(packetIndex+1<packets.length && packets[packetIndex+1][0]<reply+1)packetIndex++
  if(packetIndex>=0) endpoints.push({frame:frame.i,timeS:frame.t,tick:packets[packetIndex][1]})
}
const summary={mode,scenario:header.scenario,workerHz:1/dt,ticks:deliveredTick,
  workerPackets:packets.length,rightRigSamples:result.length,rightRigJoints:Object.keys(byJoint).length,
  matchedSelections:mode==='learned'?null:result.filter(r=>r.nativeSelection===r.observedSelection).length,
  rootM:stats(result.map(r=>r.rootM)),headingDeg:stats(result.map(r=>r.headingDeg)),
  planarVelocityMps:speeds.length?{error:stats(speeds.map(v=>v.error)),
    nativePeak:Math.max(...speeds.map(v=>v.source)),portPeak:Math.max(...speeds.map(v=>v.port))}:null,
  posePositionM:stats(reports.map(r=>r.positionM)),poseAngleDeg:stats(reports.map(r=>r.angleDeg)),
  viewportFramesWithWorkerReply:endpoints.length}
const sha256=async path=>createHash('sha256').update(await readFile(path)).digest('hex')
const provenance={nativeTraceSha256:await sha256(nativePath),replayInputSha256:await sha256(replayPath),
  bevyInput:header.extra.input_seam,bevyTiming:header.extra.dt_mode,environment,selectionKind,
  build:header.extra.reference_capture}
await writeFile(stem+'.native-rig-report.json',JSON.stringify({summary,provenance,byJoint,frames:result,viewportFrameTicks:endpoints},null,2))
console.log(JSON.stringify(summary))
