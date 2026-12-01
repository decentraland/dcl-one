import assert from 'node:assert/strict'
import { mkdir,readFile,writeFile } from 'node:fs/promises'
import { dirname,resolve } from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {analysisBank} from './capture-bank.mjs'
const trace=async file=>(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const rms=values=>values.length ? Math.sqrt(values.reduce((sum,v)=>sum+v*v,0)/values.length) : null
const covers=(piece,frame)=>piece && frame>=piece.first && frame<=piece.last
const degrees=180/Math.PI
const rotationError=a=>Math.abs(Math.atan2(Math.sin(a),Math.cos(a)))*degrees
async function replay(file,header,frames,dt){
  const packets=JSON.parse(await readFile(file.replace(/\.jsonl$/,'.worker.json'),'utf8'))
  const events=[]
  let ticks=0
  for(const [,end,steps,x,z,yaw] of packets){
    assert(steps>0 && end===ticks+steps,'Discontinuous Carousel worker trace')
    const tail=events.at(-1),cameraYaw=yaw*degrees
    if(!tail || tail.right!==x || tail.fwd!==z || tail.cameraYaw!==cameraYaw)
      events.push({t:ticks*dt,right:x,fwd:z,cameraYaw,setCameraYaw:true})
    ticks=end
  }
  assert(ticks>=Math.round(header.extra.duration/dt),'Incomplete Carousel worker trace')
  assert(Math.abs(header.extra.camera_yaw)<1e-6,'Native replay starts with zero camera yaw')
  const scenario={id:header.scenario,settle:header.extra.settle,duration:ticks*dt,camera_yaw:0,events}
  const out=resolve(dirname(file),'unity',scenario.id),input=resolve(out,'input')
  await mkdir(input,{recursive:true})
  await writeFile(resolve(input,'scenario.json'),JSON.stringify(scenario))
  execFileSync('pwsh',['-NoProfile','-File',resolve(import.meta.dirname,'carousel-record.ps1'),
    '-ScenarioDir',input,'-OutputFolder',out],{windowsHide:true,stdio:'inherit'})
  const bytes=await readFile(resolve(out,scenario.id+'.jsonl'))
  const native=bytes.toString().trim().split(/\r?\n/).map(JSON.parse),settle=Math.round(scenario.settle/dt)
  assert.equal(native.length,settle+ticks)
  let maxYaw=0,maxRoot=0,maxToe=0
  for(const [,end,,,,,selected,yaw,left,right,x,z] of packets){
    const n=native[settle+end-1]
    assert.equal(selected,n.frame,'Unity frame diverged on captured input at tick '+end)
    maxYaw=Math.max(maxYaw,rotationError(yaw-n.yaw/degrees))
    maxRoot=Math.max(maxRoot,Math.hypot(x-n.x,z-n.z))
    maxToe=Math.max(maxToe,Math.abs(left-n.points[16]),Math.abs(right-n.points[28]))
  }
  assert(maxYaw<.3 && maxRoot<.002 && maxToe<.005,'Unity and SDK solver outputs diverged')
  let published=-1,replies=0
  const indices=frames.map(row=>{
    const put=row.extra.stage?.reply?.relay?.b_put
    if(put!==undefined){
      replies++
      while(published+1<packets.length && packets[published+1][0]<put+1)published++
    }
    return settle+(published<0?0:packets[published][1])-1
  })
  assert(replies && published>=0,'Missing scene reply timestamps for Unity replay alignment')
  await writeFile(resolve(out,'player-native-ticks.json'),JSON.stringify(indices))
  return {native,indices,worker:{packets:packets.length,ticks,replies,edges:events.length,maxYaw,maxRoot,maxToe,
    nativeSha256:createHash('sha256').update(bytes).digest('hex')}}
}
function measure(header,frames,byKey,source,indices){
  const jumps=source.map((row,i)=>i>0 && Math.abs(row.frame-source[i-1].frame)>2)
  let requested=0,dominant=0,stock=0,settled=0,settledRequested=0,settledDominant=0,empty=0
  const phase=[],angles=[],distances=[],settledPhase=[]
  const origin=header.extra.start_pos??header.extra.spawn
  for(const [i,row] of frames.entries()){
    // The native trace includes its settle ticks. Bevy starts its output when the input is armed.
    const index=indices[i]
    const ref=source[index], active=row.extra.anim??[]
    const key=row.extra.anim_state?.src?.split('/').at(-1)?.replace(/\.glb$/,'')
    const asked=covers(byKey.get(key),ref.frame)
    if(asked) requested++
    if(active.some(a=>a.w>.01 && !byKey.has(a.clip))) stock++
    if(!active.length) empty++
    const main=active.reduce((best,next)=>!best || best.w<next.w ? next : best,undefined)
    const piece=byKey.get(main?.clip),matches=covers(piece,ref.frame)
    if(matches) dominant++
    // During a stream or blend, a previous piece can remain dominant. Report those frames too.
    const stable=!jumps.slice(Math.max(0,index-12),index+1).some(Boolean)
    if(stable){settled++;if(asked) settledRequested++;if(matches) settledDominant++}
    if(matches){
      const decoded=piece.first+main.t*(piece.last-piece.first)
      const err=(decoded-ref.frame)*1000/piece.rate
      phase.push(err)
      if(stable) settledPhase.push(err)
    }
    const delta=(row.yaw_avatar-ref.yaw)*Math.PI/180
    angles.push(Math.atan2(Math.sin(delta),Math.cos(delta))*180/Math.PI)
    if(origin && row.pos)distances.push(Math.hypot(row.pos[0]-origin[0]-ref.x,row.pos[2]-origin[2]-ref.z))
  }
  return {frames:frames.length,requested,dominant,stock,empty,
    settled,settledRequested,settledDominant,phaseRmsMs:rms(phase),settledPhaseRmsMs:rms(settledPhase),
    headingRmsDeg:rms(angles),rootRmsMeters:rms(distances)}
}
const requireWorker=process.argv.includes('--require-worker')
const files=process.argv.slice(2).filter(v=>v!=='--require-worker')
assert(files.length,'Pass Bevy movement trace JSONL files')
for(const file of files){
  const [header,...all]=await trace(file)
  const {meta,pieces,native:bytes}=await analysisBank(header,'carousel')
  const native=bytes.toString().trim().split(/\r?\n/).map(JSON.parse)
  const byKey=new Map(pieces.map(piece=>[piece.key,piece]))
  const frames=all.filter(row=>row.type==='frame')
  // At 60 Hz, a 50 Hz source tick may be applied to either adjacent SDK
  // frame. Identify the delivered tick using requested root velocity alone.
  // Never fit phase or heading, and never look outside one source tick.
  let previous=-1, adjusted=0, maxClockAdjustment=0
  function indexAt(row){
    const expected=Math.min(native.length-1,Math.floor((row.t+header.extra.settle)/meta.fixedDt+.0001))
    const v=row.extra.vel_requested
    let best=Math.max(expected,previous)
    const error=k=>(v[0]-native[k].vx)**2+(v[2]-native[k].vz)**2
    if(v)for(const k of [expected-1,expected+1]){
      if(k<0||k>=native.length||k<previous)continue
      if(error(k)+1e-12<error(best))best=k
    }
    if(best!==expected)adjusted++
    maxClockAdjustment=Math.max(maxClockAdjustment,Math.abs(best-expected))
    return previous=best
  }
  const nominal=measure(header,frames,byKey,native,frames.map(indexAt))

  let metrics=nominal
  const report={scenario:header.scenario,dt:header.extra.dt_mode,adjusted,maxClockAdjustmentMs:maxClockAdjustment*meta.fixedDt*1000}
  if(requireWorker){
    const {native:actual,indices,worker}=await replay(file,header,frames,meta.fixedDt)
    metrics=measure(header,frames,byKey,actual,indices)
    Object.assign(report,{nominal,actual:metrics,worker,assets:header.extra.reference_capture})
    await writeFile(file.replace(/\.jsonl$/,'.comparison.json'),JSON.stringify(report,null,2))
  }
  console.log(JSON.stringify({...report,...metrics}))
  if(header.extra.dt_mode==='fixed'){
    const {settled,settledRequested,settledDominant,stock,empty,settledPhaseRmsMs,headingRmsDeg}=metrics
    assert(frames.length && settled>0,'Empty capture or no stable interval')
    assert.equal(stock,0,'Stock animation leaked through')
    assert.equal(empty,0,'Missing animation player')
    assert.equal(settledRequested,settled,'Selected Carousel piece diverged after settling')
    assert(settledDominant===settled && settledPhaseRmsMs<100,'Settled player pose phase diverged')
    assert(headingRmsDeg<5,'Bevy player heading diverged from native Unity')
  }
}
