import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspMoverLive} from '../../references/gasp-mover/live.ts'

const [trace, bankDirectory] = process.argv.slice(2)
assert(trace?.endsWith('.jsonl')&&bankDirectory,'Pass a stamped Bevy trace and prepared GASP live bank directory')
const sidecar=name=>trace.replace(/\.jsonl$/,'.'+name+'.json')
const json=async path=>JSON.parse(await readFile(path,'utf8'))
const data=path=>readFile(join(bankDirectory,path))
const meta=JSON.parse(await data('manifest.json'))
const floats=buffer=>new Float32Array(buffer.buffer,buffer.byteOffset,buffer.byteLength/4)
const [clips,roots,banks,batch,worker,boot]=await Promise.all([
  data('clips.bin'),data('root-tracks.bin'),Promise.all(meta.banks.map(async (index,i)=>({
    index,data:floats(await data('bank-'+i+'.f32')),
    pca:index.pca?floats(await data('bank-'+i+'.pca.f32')):undefined,
  }))),json(sidecar('input-frames')),json(sidecar('worker')),json(sidecar('warmup')),
])
assert(Number.isFinite(boot.initialYaw)&&Number.isFinite(boot.initialCameraYaw),'Missing scene reset angles')
assert(Array.isArray(boot.warmup)&&boot.warmup.length>0,'Missing measured scene warmup')
assert(batch.every(packet=>packet.run===boot.run&&!packet.dropped),'Expected one complete stamped run')
const clockBootFrames=boot.clockBootFrames??0
assert(Number.isInteger(clockBootFrames)&&clockBootFrames>=0,'Invalid Mover clock warmup')

// Weighted randomness only applies to idle breaks. The short unbroken
// scripted pre-roll records the real idle pose before a movement starts.
const live=createGaspMoverLive(meta,clips,roots,banks,()=>.5)
live.reset(boot.initialYaw,boot.initialCameraYaw,{clockBootFrames})
for(const [,dt,cameraYaw] of boot.warmup){
  assert(dt>0&&Number.isFinite(cameraYaw),'Invalid scene warmup step')
  live.step({forward:0,right:0,cameraYaw,walk:false,sprint:false},dt)
}
const bootPhase=live.phase
const stamped=worker.filter(row=>Number.isInteger(row[16]))
const byFrame=new Map(stamped.map(row=>[row[16],row]))
assert(stamped.length>10&&byFrame.size===stamped.length,'Expected unique stamped worker snapshots')
const samples=batch.flatMap(packet=>packet.samples)
assert(samples.length>10)
assert.equal(samples.length,new Set(samples.map(row=>row[0])).size,'Duplicate stamped input')

const pressed=(mask,bit)=>Number(Boolean(mask&bit))
const radians=Math.PI/180
let position=0, height=0, angle=0, phase=0, matches=0, compared=0, firstDifference
for(const [id,dt,buttons,cameraYaw,jump,strafe,aim] of samples){
  if(!(dt>0))continue
  live.step({
    forward:pressed(buttons,1)-pressed(buttons,2),
    right:pressed(buttons,8)-pressed(buttons,4),
    walk:Boolean(buttons&16),sprint:Boolean(buttons&32),cameraYaw:cameraYaw*radians,jump:Boolean(jump),
    rotationMode:aim?'aim':strafe?'strafe':'movement',
  },dt)
  const row=byFrame.get(id)
  if(!row)continue
  compared++
  const positionError=Math.hypot(row[10]-live.state[0],row[11]-live.state[1])
  const rotation=row[9]-live.state[2]
  const angleError=Math.abs(Math.atan2(Math.sin(rotation),Math.cos(rotation)))
  const clipMatches=row[14]===live.clip
  const phaseError=clipMatches?Math.abs(row[8]-live.phase):Infinity
  const heightError=row[18]===undefined?0:Math.abs(row[18]-(live.airState?.height??Infinity))
  const matchingAir=row[19]===undefined||Boolean(row[19])===live.airState?.airborne
  matches+=Number(clipMatches)
  position=Math.max(position,positionError)
  phase=Math.max(phase,phaseError)
  angle=Math.max(angle,angleError)
  height=Math.max(height,heightError)
  if(!firstDifference&&(positionError>1e-6||heightError>1e-6||!matchingAir||angleError>1e-6||phaseError>1e-6)){
    firstDifference={id,positionError,heightError,matchingAir,angleError,phaseError,expected:[row[14],row[8]],actual:[live.clip,live.phase]}
  }
}
const result={trace,bootPhase,clockBootFrames,warmup:boot.warmup.length,frozen:boot.frozenCount,arrivals:samples.length,compared,clipMatches:matches,
  maxPosition:position,maxHeight:height,maxAngle:angle,maxPhase:phase,firstDifference}
console.log(JSON.stringify(result))
if(firstDifference||compared!==byFrame.size)process.exitCode=1
