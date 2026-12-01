import assert from 'node:assert/strict'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {dirname,resolve} from 'node:path'
import {analysisBank} from './capture-bank.mjs'

const local=resolve(import.meta.dirname,'../../.local')
const rms=values=>values.length?Math.sqrt(values.reduce((sum,v)=>sum+v*v,0)/values.length):null
const circle=degrees=>Math.atan2(Math.sin(degrees*Math.PI/180),Math.cos(degrees*Math.PI/180))*180/Math.PI
const inPiece=(p,take,frame)=>p && p.take===take && frame>=p.first-.01 && frame<=p.last+.01
function parseCSV(bytes){
  const [header,...lines]=bytes.toString().trim().split(/\r?\n/)
  const fields=header.split(',')
  return lines.map(line=>Object.fromEntries(line.split(',').map((value,i)=>[fields[i],Number(value)])))
}
function measure(bank,header,frames,native,indices){
  const clips=bank.meta.clips,byKey=new Map(bank.pieces.map(p=>[p.key,p]))
  const sourceFrame=(take,time)=>clips[take].first+Math.min(clips[take].count-1,time*30)
  const byTick=new Map(native.map(r=>[r.tick,r]))
  const heading=[],phase=[],settledPhase=[],root=[]
  let requested=0,dominantTarget=0,dominantBlend=0,settled=0,settledRequested=0,settledPlaying=0,stock=0,empty=0
  const origin=header.extra.start_pos??header.extra.spawn
  for(const [i,r] of frames.entries()){
    const tick=indices[i],ref=byTick.get(tick)
    assert(ref && Number.isFinite(ref.rootFacingX),'Missing native output for tick '+tick)
    const frame=sourceFrame(ref.clip,ref.clipTime), prev=sourceFrame(ref.prevClip,ref.prevTime)
    const wanted=r.extra.anim_state?.src?.split('/').at(-1)?.replace(/\.glb$/,'')
    const asked=inPiece(byKey.get(wanted),ref.clip,frame)
    if(asked)requested++
    const active=r.extra.anim??[]
    if(active.some(a=>a.w>.01 && !byKey.has(a.clip)))stock++
    if(!active.length)empty++
    const main=active.reduce((best,next)=>!best||best.w<next.w?next:best,undefined)
    const piece=byKey.get(main?.clip),matches=inPiece(piece,ref.clip,frame)
    if(matches)dominantTarget++
    if(ref.blend<.5 ? inPiece(piece,ref.prevClip,prev) : matches)dominantBlend++
    const stable=ref.blend>=.999 && tick>=6 && byTick.get(tick-6)?.selectedFrame===ref.selectedFrame
    if(stable){settled++;if(asked)settledRequested++;if(matches)settledPlaying++}
    if(matches){
      const error=(piece.first+main.t*(piece.last-piece.first)-frame)*1000/piece.rate
      phase.push(error);if(stable)settledPhase.push(error)
    }
    const yaw=Math.atan2(ref.rootFacingX,ref.rootFacingY)*180/Math.PI
    heading.push(circle(r.yaw_avatar-yaw))
    if(origin && r.pos)root.push(Math.hypot(r.pos[0]-origin[0]-ref.rootX,r.pos[2]-origin[2]-ref.rootY))
  }
  return {frames:frames.length,requested,dominantTarget,
    dominantBlend,settled,settledRequested,settledPlaying,stock,empty,phaseRmsMs:rms(phase),settledPhaseRmsMs:rms(settledPhase),
    headingRmsDeg:rms(heading),rootRmsMeters:rms(root)}
}
const hash=buffer=>createHash('sha256').update(buffer).digest('hex')
async function actualReplay(bank,path,header,frames,recordRig){
  const packets=JSON.parse(await readFile(path.replace(/\.jsonl$/,'.worker.json'),'utf8'))
  const events=[]
  let ticks=0
  for(const [,end,steps,x,y] of packets){
    assert(steps>0 && end===ticks+steps,'Incomplete O3DE worker input')
    if(!events.length || events.at(-1).right!==x || events.at(-1).fwd!==y)events.push({t:ticks/60,right:x,fwd:y})
    ticks=end
  }
  assert(ticks>=Math.round(header.extra.duration*60),'Incomplete O3DE simulation')
  assert.equal(header.extra.camera_yaw,0,'Native fixture starts facing +Y')
  const scenario={id:header.scenario,fps:60,camera_yaw:0,settle:header.extra.settle,duration:ticks/60,events}
  const output=resolve(dirname(path),'game-launcher',scenario.id)
  await mkdir(output,{recursive:true})
  const file=resolve(output,'actual-input.json')
  await writeFile(file,JSON.stringify(scenario))
  execFileSync('pwsh',['-NoProfile','-File',resolve(import.meta.dirname,'o3de-record.ps1'),'-GraphInput',
    '-Scenario',file,'-OutputFolder',output,...(recordRig?['-RecordRightRig']:[]),
    ...(scenario.id==='turn180-full-run-W' && header.extra.dt_mode==='real'?['-Screenshots']:[])],
    {stdio:'inherit',windowsHide:true})
  const nativeBytes=await readFile(resolve(output,scenario.id+'.csv'))
  const native=parseCSV(nativeBytes),byTick=new Map(native.map(r=>[r.tick,r]))
  let maxTime=0,maxWeight=0,maxHeadingDeg=0
  for(const [,end,,x,y,selected,take,time,prevTake,prevTime,weight,yaw] of packets){
    const r=byTick.get(end-1)
    assert(r && Math.abs(r.inputX-x)<.00051 && Math.abs(r.inputY-y)<.00051,'Native launcher received different input')
    assert.equal(r.selectedFrame>1e12?-1:r.selectedFrame,selected,'Native selected row differs at '+r.tick)
    assert.equal(r.clip,take,'Native current take differs at '+r.tick)
    assert.equal(r.prevClip,prevTake,'Native previous take differs at '+r.tick)
    maxTime=Math.max(maxTime,Math.abs(time-r.clipTime),Math.abs(prevTime-r.prevTime))
    maxWeight=Math.max(maxWeight,Math.abs(weight-r.blend))
    maxHeadingDeg=Math.max(maxHeadingDeg,Math.abs(circle((yaw-Math.atan2(r.rootFacingX,r.rootFacingY))*180/Math.PI)))
  }
  assert(maxTime<.002 && maxWeight<.001 && maxHeadingDeg<.5,'Native pose cursors, blend or root facing drifted')
  let index=-1,replies=0
  const indices=frames.map(row=>{
    const put=row.extra.stage?.reply?.relay?.b_put
    if(put!==undefined){
      replies++
      while(index+1<packets.length && packets[index+1][0]<put+1)index++
    }
    return index<0?-1:packets[index][1]-1
  })
  assert(replies && index>=0,'No scene reply timestamps for native alignment')
  await writeFile(resolve(output,'player-native-ticks.json'),JSON.stringify(indices))
  return {actual:measure(bank,header,frames,native,indices),worker:{ticks,packets:packets.length,edges:events.length,
    replies,maxTime,maxWeight,maxHeadingDeg,trace:resolve(output,scenario.id+'.csv'),nativeSha256:hash(nativeBytes),
    graphPrefabSha256:hash(await readFile(resolve(local,'o3de-native/Cache/pc/assets/levels/graphinput/graphinput.spawnable')))}}
}
const requireWorker=process.argv.includes('--require-worker')
const recordRig=process.argv.includes('--native-rig')
assert(!recordRig || requireWorker,'O3DE right rig requires actual-input replay')
const paths=process.argv.slice(2).filter(v=>!['--require-worker','--native-rig'].includes(v))
assert(paths.length,'Pass one or more Bevy movement traces')
for(const path of paths){
  const [header,...rows]=(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const frames=rows.filter(r=>r.type==='frame')
  const bank=await analysisBank(header,'o3de')
  const native=parseCSV(bank.native)
  const ticks=frames.map(row=>Math.min(native.at(-1).tick,Math.round(row.t*60)))
  const nominal=measure(bank,header,frames,native,ticks)
  const report={scenario:header.scenario,dt:header.extra.dt_mode,...nominal}
  if(requireWorker){
    const replay=await actualReplay(bank,path,header,frames,recordRig)
    Object.assign(report,{nominal,...replay,assets:header.extra.reference_capture??{format:'legacy/unpinned'},runtime:bank.runtime})
    await writeFile(path.replace(/\.jsonl$/,'.comparison.json'),JSON.stringify(report,null,2))
  }
  console.log(JSON.stringify(report))
  if(header.extra.dt_mode==='fixed'){
    const {settled,stock,empty,settledRequested,settledPlaying,settledPhaseRmsMs,headingRmsDeg}=report.actual??nominal
    assert(frames.length && settled>0,'Empty capture or no settled O3DE playback')
    assert.equal(stock,0,'Stock locomotion leaked into matched playback')
    assert.equal(empty,0,'Missing active player clip')
    assert.equal(settledRequested,settled,'Wrong selected piece after native blend')
    assert(settledPlaying===settled && settledPhaseRmsMs<100,'Incorrect settled animation cursor')
    assert(headingRmsDeg<5,'DCL avatar heading differs from O3DE root facing')
  }
}
