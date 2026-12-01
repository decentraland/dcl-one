import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {createReadStream} from 'node:fs'
import {dirname,resolve} from 'node:path'
import {readVoxellData} from './voxell-data.mjs'

// Native Bevy reads the actual SDK action axes and the exact number of fixed
// ticks. Asset loading and scene→player delivery stay outside the native oracle.
export async function workerOracle(file,header,frames,pieces,worker,expectedDatabase){
  const events=[]
  let total=0
  for(const [,tick,steps,right,fwd,sprint] of worker){
    assert.equal(total+steps,tick,'Discontinuous Voxell worker trace')
    const prior=events.at(-1)
    if(!prior || prior.right!==right || prior.fwd!==fwd || prior.sprint!==Boolean(sprint))
      events.push({t:(total+1)/60,right,fwd,sprint:Boolean(sprint)})
    total=tick
  }
  assert(total>=Math.round(header.extra.duration*60),'Incomplete Voxell worker trace')
  const scenario={id:header.scenario,fps:60,settle:header.extra.settle-1/60,duration:(total+1)/60,events}
  const hash=data=>createHash('sha256').update(data).digest('hex')
  const serialized=JSON.stringify(scenario)
  const captureDir=resolve(dirname(file),'voxell-rust',header.scenario)
  const upstream=resolve(import.meta.dirname,'../../.local/voxell-upstream')
  await mkdir(captureDir,{recursive:true})
  const input=resolve(captureDir,'input.json'),trace=resolve(captureDir,'trace.json'),info=resolve(captureDir,'origin.json')
  let cached
  try{cached=JSON.parse(await readFile(info))}catch(e){if(e.code!=='ENOENT')throw e}
  let bytes
  if(cached?.input===hash(serialized)){
    bytes=await readFile(trace)
    assert.equal(hash(bytes),cached.output,'Damaged native actual-input fixture')
    if(expectedDatabase)assert.equal(cached.database,expectedDatabase,'Different recorded Voxell database')
  }else{
    const database=hash(JSON.stringify(await readVoxellData(resolve(import.meta.dirname,'../..'))))
    if(expectedDatabase)assert.equal(database,expectedDatabase,'Native Voxell dataset differs from the captured scene')
    const exe=resolve(upstream,'target/debug/parity_replay.exe')
    await writeFile(input,serialized)
    execFileSync(exe,[input,captureDir,'--no-pictures'],{cwd:upstream,env:{...process.env,BEVY_ASSET_ROOT:upstream},
      timeout:90000,windowsHide:true,stdio:'ignore'})
    bytes=await readFile(trace)
    const digest=createHash('sha256')
    for await(const part of createReadStream(exe))digest.update(part)
    await writeFile(info,JSON.stringify({input:hash(serialized),output:hash(bytes),database,executable:digest.digest('hex')}))
  }
  const native=JSON.parse(bytes).frames
  let maxToeDelta=0,maxHeadingDelta=0,maxPhaseDelta=0
  for(const [,tick,,,,,take,phase,heading,sceneYaw,left,right] of worker){
    const n=native[tick]
    assert(n,'Missing native tick '+tick)
    assert.equal(take,n.pose_chunk,'Voxell selected a different take on actual input at tick '+tick)
    maxPhaseDelta=Math.max(maxPhaseDelta,Math.abs(phase-n.sampled_time))
    const delta=heading-Math.PI+sceneYaw-(n.avatar_yaw+150)*Math.PI/180
    maxHeadingDelta=Math.max(maxHeadingDelta,Math.abs(Math.atan2(Math.sin(delta),Math.cos(delta)))*180/Math.PI)
    maxToeDelta=Math.max(maxToeDelta,Math.abs(left-n.left_toe[1]),Math.abs(right-n.right_toe[1]))
  }
  assert(maxPhaseDelta<.001 && maxHeadingDelta<.1 && maxToeDelta<.005,
    'Voxell actual-input cursor / heading / toe diverged: '+JSON.stringify({maxPhaseDelta,maxHeadingDelta,maxToeDelta}))
  let delivered=-1,replies=0
  const ticks=frames.map(row=>{
    const at=row.extra.stage?.reply?.relay?.b_put
    if(at!==undefined){
      replies++
      while(delivered+1<worker.length && worker[delivered+1][0]<at+1)delivered++
    }
    return delivered<0?0:worker[delivered][1]
  })
  assert(replies>0 && delivered>0,'No SDK relay timestamps')
  const aligned=ticks.map(i=>{
    const n=native[i],first=pieces.find(p=>p.take===n.pose_chunk),last=pieces.findLast(p=>p.take===n.pose_chunk)
    return {tick:i,frame:Math.min(last.last,first.first+n.sampled_time*first.rate),toes:[n.left_toe[1],n.right_toe[1]]}
  })
  await writeFile(file.replace(/\.jsonl$/,'.actual-native.json'),JSON.stringify(aligned))
  return {native,ticks,sceneYaw:worker[0][9],checks:{ticks:total,replies,maxToeDelta,maxHeadingDelta,maxPhaseDelta}}
}
