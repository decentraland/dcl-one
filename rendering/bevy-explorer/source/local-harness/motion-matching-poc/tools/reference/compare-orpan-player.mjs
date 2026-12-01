import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {analysisBank} from './capture-bank.mjs'
const requireWorker=process.argv.includes('--require-worker')
const rms=values=>values.length?Math.sqrt(values.reduce((sum,x)=>sum+x*x,0)/values.length):null
function replayWorker(original,worker,settle){
  const engine=original()
  for(let i=0;i<Math.round(settle*60);i++)engine.sim(1/60)
  let tick=0,frameError=0,toeError=0,sinceSwitch=0
  function snapshot(){
    const {R,S}=engine
    return {frame:R.cf+R.ph,take:S.ci[R.cf],yaw:S.th[R.cf]+R.yaw-Math.PI,toes:[R.disp[52],R.disp[64]],
      switches:R.sw,sinceSwitch,tick}
  }
  const outputs=[{at:-Infinity,ref:snapshot()}]
  for(const [at,end,steps,x,z,run,frame,selection,left,right,,,turn] of worker){
    engine.setInput(x,z,Boolean(run),turn)
    for(let i=0;i<steps;i++){
      const previous=engine.R.sw
      engine.sim(1/60)
      sinceSwitch=engine.R.sw===previous?sinceSwitch+1:0
    }
    tick+=steps
    assert.equal(tick,end,'Discontinuous worker input capture')
    const ref=snapshot()
    assert.equal(ref.switches,selection,'Actual SDK input selected a different transition from upstream')
    frameError=Math.max(frameError,Math.abs(frame-ref.frame))
    toeError=Math.max(toeError,Math.abs(left-ref.toes[0]),Math.abs(right-ref.toes[1]))
    outputs.push({at,ref})
  }
  assert(frameError<.001 && toeError<.0001,'Native matcher differs on captured SDK input')
  return {outputs,tick,frameError,toeError}
}
function measure(pieces,frames,references){
  let requested=0,settled=0,correct=0,stock=0
  const phases=[],headings=[]
  for(let i=0;i<frames.length;i++){
    const row=frames[i],ref=references[i],active=row.extra.anim??[]
    if(active.some(a=>!pieces.has(a.clip)&&a.w>.01))stock++
    const key=row.extra.anim_state?.src?.split('/').pop()?.replace(/\.glb$/,'')
    const match=pieces.get(key)?.take===ref.take
    if(match)requested++
    const main=active[0],piece=pieces.get(main?.clip)
    if(ref.sinceSwitch>=18){
      settled++;if(match)correct++
      if(piece?.take===ref.take)phases.push((piece.first+main.t*(piece.last-piece.first)-ref.frame)*1000/piece.rate)
    }
    const a=row.yaw_avatar*Math.PI/180+ref.yaw
    headings.push(Math.atan2(Math.sin(a),Math.cos(a))*180/Math.PI)
  }
  return {requested,settled,correct,stock,settledPhaseRmsMs:rms(phases),headingRmsDeg:rms(headings)}
}
for(const file of process.argv.slice(2).filter(v=>v!=='--require-worker')){
  const [header,...rows]=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const bank=await analysisBank(header,'orpan')
  const pieces=new Map(bank.pieces.map(p=>[p.key,p]))
  const scheduled=JSON.parse(bank.native)
  let age=0
  for(let i=0;i<scheduled.length;i++){
    age=i>0&&scheduled[i-1].switches===scheduled[i].switches?age+1:0
    scheduled[i].sinceSwitch=age
  }
  const frames=rows.filter(row=>row.type==='frame')
  const fixture=frames.map(row=>scheduled[Math.min(scheduled.length-1,Math.round(row.t*60))])
  const nominal=measure(pieces,frames,fixture)
  let actual=nominal
  let worker
  try{worker=JSON.parse(await readFile(file.replace(/\.jsonl$/,'.worker.json')))}
  catch(error){if(error.code!=='ENOENT')throw error}
  if(requireWorker)assert(worker?.length,'Missing scene-worker trace')
  if(worker){
    const {native:original}=await import(pathToFileURL(bank.core).href)
    const replay=replayWorker(original,worker,header.extra.settle)
    if(requireWorker)assert(replay.tick>=Math.round(header.extra.duration*60),'Incomplete Orpan input trace')
    let published=0,replies=0
    const aligned=frames.map(row=>{
      const reply=row.extra.stage?.reply
      // b_put is when the scene's CRDT reply entered the relay. It shares the
      // worker's epoch; Date.now() in the trace has one millisecond resolution.
      if(reply?.relay?.b_put!==undefined){
        replies++
        while(published+1<replay.outputs.length && replay.outputs[published+1].at<reply.relay.b_put+1)published++
      }
      return replay.outputs[published].ref
    })
    assert(replies>0 && published>0,'No independent scene reply timestamps')
    actual=measure(pieces,frames,aligned)
    await writeFile(file.replace(/\.jsonl$/,'.actual-native.json'),JSON.stringify(aligned))
    console.log(JSON.stringify({scenario:header.scenario,actualInputTicks:replay.tick,matchedReplies:replies,
      maxSourceFrameError:replay.frameError,maxToeDeltaM:replay.toeError,nominal}))
  }
  console.log(JSON.stringify({scenario:header.scenario,dt:header.extra.dt_mode,frames:frames.length,...actual}))
  if(header.extra.dt_mode==='fixed'){
    assert.equal(actual.stock,0,'Stock locomotion leaked through')
    assert(actual.settled && actual.correct===actual.settled,'Unexpected take after 300 ms')
    assert(actual.settledPhaseRmsMs!==null && actual.settledPhaseRmsMs<100,'Settled player phase diverged')
    assert(actual.headingRmsDeg<5,'Incorrect player facing')
  }
}
