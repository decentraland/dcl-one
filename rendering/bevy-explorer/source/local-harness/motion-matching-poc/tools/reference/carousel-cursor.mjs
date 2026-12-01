// Compare the Unity cursor with the animation Bevy actually presented on the same CRDT delivery.
import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {resolve,dirname} from 'node:path'
import {analysisBank} from './capture-bank.mjs'
const json=async p=>JSON.parse(await readFile(p,'utf8'))
const lines=async p=>(await readFile(p,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
function stats(values){
  if(!values.length)return {n:0}
  const order=values.map(Math.abs).sort((a,b)=>a-b)
  return {n:values.length,bias:values.reduce((s,v)=>s+v,0)/values.length,
    rms:Math.sqrt(values.reduce((s,v)=>s+v*v,0)/values.length),p95Abs:order[Math.ceil(order.length*.95)-1]}
}
for(const file of process.argv.slice(2)){
  const [header,...all]=await lines(file),frames=all.filter(r=>r.type==='frame')
  const folder=resolve(dirname(file),'unity',header.scenario)
  const indices=await json(resolve(folder,'player-native-ticks.json'))
  const source=await lines(resolve(folder,header.scenario+'.jsonl'))
  assert.equal(indices.length,frames.length,'Every presented frame needs a delivered native tick')
  assert(indices.every(n=>Number.isInteger(n) && n>=0 && n<source.length),'Native tick outside recorded data')
  const packets=await json(file.replace(/\.jsonl$/,'.worker.json'))
  const {pieces,meta}=await analysisBank(header,'carousel'),byKey=new Map(pieces.map(p=>[p.key,p]))
  const settle=Math.round(header.extra.settle/meta.fixedDt)
  const worker=new Map(packets.map(p=>[settle+p[1]-1,p]))
  const display=[],previous=[],stable=[],feedback=[],sent=[],moving=[],held=[],elapsed=[]
  let wrongClip=0,wrongPrevious=0,stock=0,was,command,lastSequence,age=0
  const clockModels=[]
  for(const [i,r] of frames.entries()){
    const tick=indices[i],oldTick=indices[Math.max(0,i-1)],ref=source[tick]
    const oldRow=frames[Math.max(0,i-1)]
    const sequence=oldRow.extra.stage?.reply?.seq
    if(!command || (sequence!==undefined && sequence!==lastSequence)){
      command=source[oldTick]
      age=0
      lastSequence=sequence
    }
    age+=r.dt
    const before=pieces.find(p=>p.first<=command.frame && command.frame<=p.last)
    const pose=offset=>[{clip:before.key,w:1,t:Math.min(1,(command.frame+offset-before.first)/(before.last-before.first))}]
    clockModels.push({held:pose(0),clocked:pose(age/meta.fixedDt)})
    const main=(r.extra.anim??[]).reduce((a,b)=>!a || b.w>a.w?b:a,undefined)
    const piece=byKey.get(main?.clip)
    if(!piece){stock++;continue}
    const pos=piece.first+main.t*(piece.last-piece.first)
    const matches=f=>piece.first<=f && f<=piece.last
    const sample=(list,f)=>list.push((pos-f)*1000/piece.rate)
    if(matches(ref.frame)){
      sample(display,ref.frame)
      const window=source.slice(Math.max(0,tick-13),tick+1)
      if(window.every((v,j)=>!j || Math.abs(v.frame-window[j-1].frame)<=2))sample(stable,ref.frame)
      if(was===tick)sample(held,ref.frame)
      else sample(moving,ref.frame)
    }else wrongClip++
    if(matches(source[oldTick].frame))sample(previous,source[oldTick].frame)
    else wrongPrevious++
    const p=worker.get(tick)
    if(was!==tick && p?.length>=17){
      const asked=pieces.find(b=>b.first<=ref.frame && ref.frame<=b.last)
      const sec=(ref.frame-asked.first)/asked.rate
      if(p[16] && p[12]>=0)sent.push(1000*(p[12]-sec))
      if(p[15] && p[14]>=0)feedback.push(1000*(p[14]-sec))
    }
    was=tick;elapsed.push(r.dt)
  }
  assert(display.length)
  const output={scenario:header.scenario,frames:frames.length,dt:header.extra.dt_mode,meanDtMs:stats(elapsed).bias*1000,
    displayMs:stats(display),settledMs:stats(stable),deliveryChangedMs:stats(moving),heldDeliveryMs:stats(held),
    previousDeliveryMs:stats(previous),feedbackMs:stats(feedback),requestedMs:stats(sent),wrongClip,wrongPrevious,stock,
    // Normalized presentation timestamps have at most 0.7 ms of JSONL rounding error in these clips.
    withinOneMs:{sameRenderFrame:display.filter(v=>Math.abs(v)<=1).length,
      previousRenderFrame:previous.filter(v=>Math.abs(v)<=1).length,total:frames.length}}
  await writeFile(file.replace(/\.jsonl$/,'.cursor.json'),JSON.stringify(output,null,2))
  await writeFile(file.replace(/\.jsonl$/,'.cursor-models.json'),JSON.stringify(clockModels))
  console.log(JSON.stringify(output))
}
