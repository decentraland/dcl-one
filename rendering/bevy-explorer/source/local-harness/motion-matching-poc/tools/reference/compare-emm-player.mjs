import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {basename,dirname,resolve} from 'node:path'
import {analysisBank} from './capture-bank.mjs'
const heading = degrees => Math.atan2(Math.sin(degrees*Math.PI/180),Math.cos(degrees*Math.PI/180))*180/Math.PI
const rms = list => list.length ? Math.sqrt(list.reduce((sum,v)=>sum+v*v,0)/list.length) : null
function measure(bank,frames,native,indices) {
  const pieces=new Map(bank.map(piece=>[piece.key,piece]))
  let stock=0, requested=0, settled=0, settledClip=0, decoded=0, withinOne=0
  const age=new Int32Array(native.length)
  for(let i=1;i<native.length;i++) age[i]=native[i].pose===native[i-1].pose+1?age[i-1]+1:0
  const headingError=[], phaseError=[]
  for (const [i,row] of frames.entries()) {
    const index=indices[i]
    const ref=native[index], active=row.extra?.anim ?? []
    const key=row.extra?.anim_state?.src?.split('/').pop()?.replace(/\.glb$/,'')
    const piece=pieces.get(key)
    const matches=piece && ref.pose>=piece.first && ref.pose<=piece.last
    if(matches) requested++
    if(active.some(a=>!pieces.has(a.clip) && a.w>.01)) stock++
    // Explorer captures the rendered world heading, rather than the protocol Euler rotation.
    headingError.push(heading(row.yaw_avatar-ref.avatarYaw))
    if(age[index]<18) continue
    settled++
    if(matches) settledClip++
    const main=active.reduce((best,a)=>!best || a.w>best.w ? a : best,undefined)
    const playing=pieces.get(main?.clip)
    if(!playing) continue
    decoded++
    const global=playing.first+main.t*(playing.last-playing.first)
    const delta=global-ref.pose
    if(Math.abs(delta)<=1) withinOne++
    phaseError.push(delta*1000/playing.rate)
  }
  const phaseRmsMs=rms(phaseError), headingRmsDeg=rms(headingError)
  return {frames:frames.length,requested,settled,settledClip,decoded,withinOne,stock,phaseRmsMs,headingRmsDeg}
}

async function replayUnity(input,header,frames,bank,fixture,mode) {
  const packets=JSON.parse(await readFile(input.replace(/\.jsonl$/,'.worker.json'),'utf8'))
  const events=[]
  let ticks=0, sameInputs=true
  for(const [,end,steps,x,z,walk] of packets) {
    assert.equal(ticks+steps,end,'Discontinuous '+mode+' worker capture')
    for(let i=ticks;i<end;i++){
      const row=fixture[i]
      if(!row || Math.abs(row.right-x)>1e-6 || Math.abs(row.fwd-z)>1e-6 || Boolean(row.walk)!==Boolean(walk))sameInputs=false
    }
    const last=events.at(-1)
    if(!last || last.right!==x || last.fwd!==z || last.walk!==Boolean(walk))
      events.push({t:ticks/60,right:x,fwd:z,walk:Boolean(walk)})
    ticks=end
  }
  assert(ticks>=Math.round(header.extra.duration*60),'Incomplete '+mode+' worker input')
  const folder=resolve(dirname(input),'unity',basename(input,'.jsonl'))
  await mkdir(folder,{recursive:true})
  const scenario={id:header.scenario,fps:60,settle:header.extra.settle,duration:(ticks+2)/60,events}
  const file=resolve(folder,'actual-input.json')
  await writeFile(file,JSON.stringify(scenario))
  let native=fixture,nativeSource='pinned fixture',nativeHash=header.extra.reference_capture?.native
  const recordRig = process.argv.includes('--native-rig')
  if(recordRig || !sameInputs || ticks>=fixture.length) {
    const args=['-batchmode','-nographics','-job-worker-count','2','-parityScenario',file,
      '-parityOutput',folder,'-logFile',resolve(folder,'unity.log')]
    if(recordRig) args.push('-recordRightRig')
    const options={timeout:240000,windowsHide:true}
    if (mode==='ponton') {
      const player=resolve(import.meta.dirname,recordRig ? '../../.local/ponton-rig-player/PontonReference.exe' :
        '../../.local/ponton-player/PontonReference.exe')
      execFileSync(player,args,options)
    } else {
      const project=resolve(import.meta.dirname,'../../.local/emm-capture/Unity')
      const editor=resolve(process.env.ProgramFiles,'Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe')
      if(recordRig) {
        const source=resolve(import.meta.dirname,'emm-replay.cs')
        const installed=resolve(project,'Assets/EmmReplay.cs')
        const current=await readFile(installed).catch(error=>{
          if(error.code!=='ENOENT') throw error
        })
        if(!current?.equals(await readFile(source))) await copyFile(source,installed)
      }
      execFileSync(editor,[...args,'-projectPath',project,'-executeMethod','EmmExport.Replay'],{...options,cwd:project})
    }
    const bytes=await readFile(resolve(folder,'trace.json'))
    nativeHash=createHash('sha256').update(bytes).digest('hex')
    native=JSON.parse(bytes).frames
    nativeSource='isolated Unity replay'
  }
  assert(native.length>ticks,'Native replay ended before the SDK sequence')
  let maxYawError=0
  for(const [,end,,,,,pose,yaw] of packets) {
    assert.equal(native[end].pose,pose,'Unity selected a different pose at SDK tick '+end)
    maxYawError=Math.max(maxYawError,Math.abs(heading(native[end].avatarYaw-yaw*180/Math.PI)))
  }
  assert(maxYawError<.25,'Native heading differs at worker output')
  let sent=-1,replies=0
  const indices=frames.map(r=>{
    const put=r.extra.stage?.reply?.relay?.b_put
    if(put!==undefined){
      replies++
      while(sent+1<packets.length && packets[sent+1][0]<put+1)sent++
    }
    return sent<0 ? 0 : packets[sent][1]
  })
  assert(replies && sent>=0,'Missing independent CRDT reply timestamps')
  await writeFile(resolve(folder,'player-native-ticks.json'),JSON.stringify(indices))
  return {actual:measure(bank,frames,native,indices),worker:{ticks,packets:packets.length,replies,
    maxYawError,nativeSource,nativeHash}}
}

export async function compareUnityPlayer(input,mode,requireWorker=false) {
  const [header,...rows] = (await readFile(input,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const {pieces:bank,native:bytes}=await analysisBank(header,mode)
  const native=JSON.parse(bytes).frames
  const frames=rows.filter(r=>r.type==='frame')
  assert(frames.length,'No Explorer frames in trace')
  const nominal=measure(bank,frames,native,frames.map(r=>Math.min(native.length-1,Math.max(0,Math.round(r.t*60)))))
  const replay=requireWorker?await replayUnity(input,header,frames,bank,native,mode):undefined
  const result=replay?.actual??nominal
  const report={scenario:header.scenario,dt:header.extra.dt_mode,...result,...(replay && {nominal,...replay})}
  if(replay) await writeFile(input.replace(/\.jsonl$/,'.comparison.json'),JSON.stringify(report,null,2))
  console.log(JSON.stringify(report))
  if(header.extra.dt_mode==='fixed') {
    const {stock,settled,settledClip,decoded,phaseRmsMs,headingRmsDeg}=result
    assert.equal(stock,0,'Stock animation present')
    assert(settled>0 && settledClip===settled,'Player requested wrong global section after transition')
    assert(decoded===settled && phaseRmsMs<100,'Settled player frame differs from Unity')
    assert(headingRmsDeg<5,'Player heading differs from Unity')
  }
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))
  for(const input of process.argv.slice(2).filter(v=>!['--require-worker','--native-rig'].includes(v)))
    await compareUnityPlayer(input,'emm',process.argv.includes('--require-worker'))
