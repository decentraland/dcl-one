import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {engineTrack,measureGround} from './ground-motion-report.mjs'

const [scenarioFile,nativeFile,engineFile]=process.argv.slice(2)
assert(engineFile?.endsWith('.jsonl'),'Pass scenario JSON, native GASP NDJSON, and stamped Bevy JSONL')
const json=async path=>JSON.parse(await readFile(path,'utf8'))
const lines=async path=>(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const [scenario,native,engine,worker,packets]=await Promise.all([
  json(scenarioFile),lines(nativeFile),lines(engineFile),json(engineFile.replace(/\.jsonl$/,'.ground.json')),
  json(engineFile.replace(/\.jsonl$/,'.input-frames.json')),
])
assert.equal(native[0].tape.name,scenario.id)
assert.equal(engine[0].scenario,scenario.id)
const frames=engine.filter(row=>row.type==='frame')
const actor=engineTrack(engine[0],frames,scenario)
const frameIds=new Map(frames.map((row,index)=>[row.extra.engine_frame,actor.track[index]]))
assert.equal(frameIds.size,frames.length,'Every engine observation must have a unique input frame')
const advanced=worker.filter(row=>row[2]>0)
assert.equal(advanced.length,packets.length,'Worker updates do not match consumed packets')
const source=native.filter(row=>row.type==='frame' && row.time>=scenario.settle-1e-6)
const [origin]=source
const degrees=180/Math.PI
const nativeTrack=source.map(row=>({t:row.time-scenario.settle,
  x:(row.actor[1]-origin.actor[1])*.01,z:(row.actor[0]-origin.actor[0])*.01,
  vx:row.velocity[1]*.01,vz:row.velocity[0]*.01,yaw:2*Math.atan2(row.actor[5],row.actor[6])*degrees}))
const solverTrack=[],pairedActor=[]
for(const [i,packet] of packets.entries()){
  const row=advanced[i]
  assert.equal(row[2],packet.samples.length,'SDK solve count differs from consumed input count')
  assert.equal(packet.samples.at(-1)[0],packet.through,'SDK solved input differs from outgoing ACK')
  const current=frameIds.get(packet.through)
  if(!current)continue
  solverTrack.push({t:current.t,x:row[9],z:row[10],vx:row[11],vz:row[12],yaw:-row[13]})
  pairedActor.push(current)
}
assert(solverTrack.length>10)
console.log(JSON.stringify({scenario:scenario.id,dtMode:engine[0].extra.dt_mode,
  inputSamples:packets.reduce((total,row)=>total+row.samples.length,0),dropped:packets.at(-1).dropped,
  solverUpdates:solverTrack.length,sourceToSolver:measureGround(nativeTrack,solverTrack),
  sourceToCapsule:measureGround(nativeTrack,actor.track),solverToCapsule:measureGround(solverTrack,pairedActor),
  replay:actor.checked}))
