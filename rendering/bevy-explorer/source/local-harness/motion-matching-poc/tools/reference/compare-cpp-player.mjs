import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {analysisBank} from './capture-bank.mjs'
import {nativeReplay} from './cpp-oracle.mjs'
const [mode,...args]=process.argv.slice(2)
const requireWorker=args.includes('--require-worker')
const files=args.filter(a=>a!=='--require-worker')
assert(files.length && ['simple','classic'].includes(mode),'Pass mode and Explorer JSONL path')
const circle=deg=>Math.atan2(Math.sin(deg*Math.PI/180),Math.cos(deg*Math.PI/180))*180/Math.PI
const rms=list=>list.length?Math.sqrt(list.reduce((sum,v)=>sum+v*v,0)/list.length):null
function measure(pieces,frames,refs){
  let requested=0,settled=0,settledRequested=0,settledDominant=0,stock=0,empty=0
  const covers=(key,n)=>{const p=pieces.get(key);return p && p.first<=n && n<=p.last}
  const heading=[],phase=[],root=[]
  for(const [i,row] of frames.entries()){
    const ref=refs[i],active=row.extra.anim??[]
    const key=row.extra.anim_state?.src?.split('/').pop()?.replace(/\.glb$/,'')
    const asked=covers(key,ref.frame)
    if(asked)requested++
    if(!active.length)empty++
    if(active.some(a=>a.w>.01 && !pieces.has(a.clip)))stock++
    const main=active.reduce((best,a)=>!best||a.w>best.w?a:best,undefined)
    if(ref.sinceSwitch>=18){
      settled++
      if(asked)settledRequested++
      if(covers(main?.clip,ref.frame)){
        settledDominant++
        const piece=pieces.get(main.clip)
        phase.push((piece.first+main.t*(piece.last-piece.first)-ref.frame)*1000/piece.rate)
      }
    }
    heading.push(circle(row.yaw_avatar-ref.avatarYaw))
    root.push(Math.hypot(row.pos[0]-frames[0].pos[0]-(ref.x-refs[0].x),row.pos[2]-frames[0].pos[2]-(ref.z-refs[0].z)))
  }
  return {frames:frames.length,requested,settled,settledRequested,settledDominant,stock,empty,
    settledPhaseRmsMs:rms(phase),headingRmsDeg:rms(heading),rootRmsMeters:rms(root)}
}
for(const file of files){
  const [header,...rows]=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const frames=rows.filter(r=>r.type==='frame')
  assert(frames.length,'Empty Explorer trace')
  const bank=await analysisBank(header,mode),native=JSON.parse(bank.native)
  assert.equal(native.mode,mode);assert.equal(native.scenario,header.scenario)
  const pieces=new Map(bank.pieces.map(p=>[p.key,p]))
  const nominal=measure(pieces,frames,frames.map(r=>native.frames[Math.min(native.frames.length-1,Math.max(0,Math.round(r.t*60)))]))
  const report={mode,scenario:header.scenario,dt:header.extra.dt_mode,nominal}
  let actual=nominal
  if(requireWorker){
    const packets=JSON.parse(await readFile(file.replace(/\.jsonl$/,'.worker.json')))
    if(bank.runtime)for(const [key,digest] of Object.entries(bank.runtime))assert.equal(digest,native.hashes[key],'SDK runtime mismatch: '+key)
    assert(packets.length && [11,13].includes(packets[0].length) && packets.every(p=>p.length===packets[0].length),'Missing SDK C++ input')
    const warmup=Array.from({length:native.warmup},()=>[0,0,0,0,packets[0][7]])
    const inputs=[...warmup]
    for(const [,end,steps,...rest] of packets){
      assert(Number.isInteger(steps)&&steps>0&&end===inputs.length-warmup.length+steps,'Discontinuous SDK input')
      for(let i=0;i<steps;i++)inputs.push(rest.slice(0,5))
    }
    assert(inputs.length-warmup.length>=Math.round(header.extra.duration*60),'Incomplete SDK input')
    const replay=await nativeReplay(mode,inputs,native.hashes)
    let selected=0,maxYawDeg=0,maxToeM=0,published=-1,replies=0,firstMismatch
    for(const packet of packets){
      const [at,tick]=packet, [frame,count,yaw]=packet.slice(8)
      const r=replay[warmup.length+tick-1].ref
      if(packet.length===13){
        const units=mode==='simple'?.01:1
        maxToeM=Math.max(maxToeM,Math.abs(r.toes[0]-packet[11])*units,Math.abs(r.toes[1]-packet[12])*units)
      }
      if(r.frame===frame&&r.selection===count)selected++
      else firstMismatch??={at,tick,nativeFrame:r.frame,sdkFrame:frame}
      maxYawDeg=Math.max(maxYawDeg,Math.abs(circle((r.yaw-yaw)*180/Math.PI)))
    }
    const aligned=frames.map(row=>{
      const put=row.extra.stage?.reply?.relay?.b_put
      if(put!==undefined){
        replies++
        while(published+1<packets.length && packets[published+1][0]<put+1)published++
      }
      return replay[warmup.length+(published<0?0:packets[published][1])-1].ref
    })
    assert(replies && published>=0,'No scene reply timestamps')
    await writeFile(file.replace(/\.jsonl$/,'.actual-native.json'),JSON.stringify(aligned))
    actual=measure(pieces,frames,aligned)
    report.actual=actual
    report.worker={ticks:inputs.length-warmup.length,packets:packets.length,selected,maxYawDeg,maxToeM:packets[0].length===13?maxToeM:undefined,replies,firstMismatch}
  }
  console.log(JSON.stringify(report))
  await writeFile(file.replace(/\.jsonl$/,'.comparison.json'),JSON.stringify(report,null,2))
  if(requireWorker){
    assert.equal(report.worker.selected,report.worker.packets,'Native selection differs on actual SDK input')
    if(report.worker.maxToeM!==undefined)assert(report.worker.maxToeM<(mode==='simple'?.0005:.02),'Native toes differ on actual scene input')
    assert(report.worker.maxYawDeg<.5,'Native root facing differs on actual SDK input')
  }
  if(header.extra.dt_mode==='fixed'){
    assert.equal(actual.stock,0,'Stock animation in player')
    assert.equal(actual.empty,0,'Missing player animation')
    assert(actual.settled>0 && actual.settled===actual.settledRequested,'Wrong settled player request')
    assert(actual.settled===actual.settledDominant && actual.settledPhaseRmsMs<100,'Wrong settled clip/phase')
    assert(actual.headingRmsDeg<5,'Wrong player heading')
  }
}
