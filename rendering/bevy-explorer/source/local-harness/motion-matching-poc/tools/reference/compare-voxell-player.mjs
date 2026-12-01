import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {analysisBank} from './capture-bank.mjs'
import {workerOracle} from './voxell-worker-oracle.mjs'

const radians=Math.PI/180
const rms=v=>v.length?Math.sqrt(v.reduce((sum,x)=>sum+x*x,0)/v.length):null
const wrap=a=>Math.atan2(Math.sin(a*radians),Math.cos(a*radians))/radians
const sourceCamera=-150*radians
function measure(header,frames,ref,pieces,meta,ticks,sceneYaw=0){
  const byKey=new Map(pieces.map(p=>[p.key,p]))
  for(const p of pieces)if(p.alternate)byKey.set(p.alternate,p)
  const start=header.extra.start_pos??header.extra.spawn??frames[0].pos
  const roots=[],headings=[],phases=[],settledPhases=[],rawPhases=[]
  const age=[]
  for(let i=0;i<ref.length;i++){
    const changed=!i || ref[i].pose_chunk!==ref[i-1].pose_chunk || Math.abs(ref[i].pose_time-ref[i-1].pose_time)>2/60
    age.push(changed?0:age[i-1]+1)
  }
  let requested=0,dominant=0,matchingBlend=0,stock=0,empty=0,settled=0,settledRequested=0,settledPlaying=0
  for (const [idx,row] of frames.entries()){
    const i=ticks[idx],n=ref[i]
    const active=row.extra.anim??[]
    if(!active.length)empty++
    if(active.some(a=>a.w>.01&&!byKey.has(a.clip)))stock++
    const askedKey=row.extra.anim_state?.src?.split('/').at(-1)?.replace(/\.glb$/,'')
    const asked=byKey.get(askedKey)
    const main=active.reduce((a,b)=>!a||b.w>a.w?b:a,null)
    const played=byKey.get(main?.clip)
    const correct=asked?.take===n.pose_chunk,playing=played?.take===n.pose_chunk
    if(correct)requested++
    if(playing)dominant++
    if(played?.take===n.dominant_chunk)matchingBlend++
    // Use native ticks even when a real-time capture skips the switch frame.
    const stable=age[i]>=21
    if(stable){settled++;if(correct)settledRequested++;if(playing)settledPlaying++}
    // During an intra-take blend the outgoing and incoming graph nodes use
    // the same motion take at independent times. Compare the target cursor.
    const channel=active.find(a=>a.clip===askedKey)
    if(correct && channel){
      const first=pieces.find(p=>p.take===asked.take).first
      const time=(asked.first-first+channel.t*(asked.last-asked.first))/asked.rate
      const last=pieces.findLast(p=>p.take===asked.take).last
      const duration=(last-first)/asked.rate
      const delta=time-Math.min(duration,Math.max(0,n.sampled_time??n.pose_time-1/60))
      rawPhases.push(delta*1000)
      // A loop crosses two equivalent display phases (end -> zero). Preserve
      // absolute cursor differences too, so a wrong take or non-loop is visible.
      const phase=(meta.loopable?.[asked.take]?delta-duration*Math.round(delta/duration):delta)*1000
      phases.push(phase)
      if(stable)settledPhases.push(phase)
    }
    headings.push(wrap(row.yaw_avatar+n.avatar_yaw-sourceCamera/radians-sceneYaw/radians))
    if(n.root){
      const x=n.root[0]-ref[0].root[0],z=n.root[1]-ref[0].root[1]
      const right=-Math.cos(sourceCamera)*x+Math.sin(sourceCamera)*z
      const forward=Math.sin(sourceCamera)*x+Math.cos(sourceCamera)*z
      roots.push(Math.hypot(row.pos[0]-start[0]-right*Math.cos(sceneYaw)-forward*Math.sin(sceneYaw),
        row.pos[2]-start[2]-forward*Math.cos(sceneYaw)+right*Math.sin(sceneYaw)))
    }
  }
  return {scenario:header.scenario,dt:header.extra.dt_mode,frames:frames.length,requested,dominant,matchingBlend,stock,empty,
    settled,settledRequested,settledPlaying,phaseSamples:phases.length,rawPhaseRmsMs:rms(rawPhases),phaseRmsMs:rms(phases),settledPhaseRmsMs:rms(settledPhases),
    headingRmsDeg:rms(headings),rootRmsMeters:rms(roots)}
}
for(const file of process.argv.slice(2).filter(s=>s!=='--require-worker')){
  const [header,...rows]=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const {pieces,native,meta,runtime}=await analysisBank(header,'voxell')
  const ref=JSON.parse(native).frames,frames=rows.filter(r=>r.type==='frame')
  const nominal=measure(header,frames,ref,pieces,meta,frames.map(r=>Math.min(ref.length-1,Math.round(r.t*60))))
  let worker
  try{worker=JSON.parse(await readFile(file.replace(/\.jsonl$/,'.worker.json')))}catch(e){if(e.code!=='ENOENT')throw e}
  if(process.argv.includes('--require-worker'))assert(worker?.length,'Missing Voxell SDK worker input')
  let actual=nominal
  if(worker){
    const replay=await workerOracle(file,header,frames,pieces,worker,runtime?.database)
    actual=measure(header,frames,replay.native,pieces,meta,replay.ticks,replay.sceneYaw)
    console.log(JSON.stringify({scenario:header.scenario,nativeInput:replay.checks,nominal}))
  }
  console.log(JSON.stringify(actual))
  if(header.extra.dt_mode==='fixed'){
    assert(frames.length && actual.settled>0 && actual.rootRmsMeters!==null,'Incomplete Voxell trace')
    assert.equal(actual.stock,0,'Stock playback leaked into Voxell')
    assert.equal(actual.empty,0,'Missing player clip')
    assert.equal(actual.settledRequested,actual.settled,'Wrong take after the native blend')
    assert.equal(actual.settledPlaying,actual.settled,'Wrong player take after the native blend')
    assert(actual.settledPhaseRmsMs!==null && actual.settledPhaseRmsMs<100 && actual.headingRmsDeg<5,'Voxell phase or heading diverged')
  }
}
