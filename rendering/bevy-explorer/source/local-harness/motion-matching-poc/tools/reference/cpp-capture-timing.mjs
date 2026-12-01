import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFile,writeFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

function quantiles(values){
  const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b)
  const at=p=>sorted.length?sorted[Math.min(sorted.length-1,Math.floor(sorted.length*p))]:null
  return {n:sorted.length,p50:at(.5),p95:at(.95),max:at(1)}
}
const memory=p=>p && {engineMiB:p.engineMemoryMiB,frameMs:p.frameMs,gpuFrameMs:p.gpuFrameMs,
  gpuFrameP50Ms:p.gpuFrameTimes?.p50Ms,cpuFrameP50Ms:p.cpuFrameTimes?.p50Ms,fps:p.fps,bottleneck:p.bottleneck}
export async function presentationTiming(file){
  const base=file.replace(/\.jsonl$/,'')
  const [header,...rows]=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const frames=rows.filter(r=>r.type==='frame')
  const {startedAt}=JSON.parse(await readFile(base+'.video.json'))
  const presentations=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_frames',
    '-show_entries','frame=pts_time','-of','json',base+'.webm'],{encoding:'utf8',windowsHide:true}))
    .frames.map(f=>startedAt+1000*Number(f.pts_time))
  assert(presentations.length,'Empty video')
  const renderAge=[],relayAge=[],videoError=[],headerDrift=[],interval=[]
  const gaps=[]
  let lastRequest,edge,pi=0,previousTime
  for(const r of frames){
    const stage=r.extra.stage, t=stage.E
    while(pi+1<presentations.length && Math.abs(presentations[pi+1]-t)<=Math.abs(presentations[pi]-t))pi++
    videoError.push(Math.abs(presentations[pi]-t))
    headerDrift.push(Date.parse(header.started_utc)+r.t*1000-t)
    if(previousTime!==undefined)interval.push(t-previousTime)
    previousTime=t
    const reply=stage.reply?.relay?.b_put
    if(Number.isFinite(reply)){renderAge.push(t-reply);relayAge.push(presentations[pi]-reply)}
    const key=r.extra.anim_state?.src?.split('/').pop()?.replace(/\.glb$/,'')
    if(key && key!==lastRequest){
      edge={key,t:r.t,at:t}
      lastRequest=key;gaps.push(edge)
    }
    if(!edge)continue
    const active=r.extra.anim??[],main=active.reduce((best,a)=>!best||a.w>best.w?a:best,undefined)
    if(edge.activeMs===undefined && active.some(a=>a.clip===edge.key && a.w>.01))edge.activeMs=t-edge.at
    if(edge.dominantMs===undefined && main?.clip===edge.key)edge.dominantMs=t-edge.at
  }
  let selection
  try{const s=JSON.parse(await readFile(join(dirname(file),'selection.perf.json')))
    selection={mode:s.mode,readyMs:s.readyAt-s.selectStartedAt,before:memory(s.beforeSelect),after:memory(s.afterSelect)}
  }catch(error){if(error.code!=='ENOENT')throw error}
  const perf=JSON.parse(await readFile(base+'.perf.json'))
  const switches=gaps.slice(1)
  const result={scenario:header.scenario,frames:frames.length,videoFrames:presentations.length,selection,afterReplay:memory(perf),
    traceWasmMiB:quantiles(frames.map(r=>r.extra.stage?.wasm_mb)),
    engineWaitHandoffMs:quantiles(frames.map(r=>r.extra.stage?.prev_wait_handoff)),
    engineMainUpdateMs:quantiles(frames.map(r=>r.extra.stage?.prev_main_update)),
    frameIntervalMs:quantiles(interval),relayToRecordedRenderMs:quantiles(renderAge),relayToNearestVideoFrameMs:quantiles(relayAge),
    closestVideoFrameErrorMs:quantiles(videoError),traceHeaderTimingMinusRenderMs:quantiles(headerDrift),
    clipRequests:switches.length,supersededBeforeActive:switches.filter(e=>e.activeMs===undefined).length,
    supersededBeforeDominant:switches.filter(e=>e.dominantMs===undefined).length,
    requestToActiveMs:quantiles(switches.map(e=>e.activeMs)),requestToDominantMs:quantiles(switches.map(e=>e.dominantMs)),switches}
  await writeFile(base+'.timing.json',JSON.stringify(result,null,2))
  return result
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))
  for(const file of process.argv.slice(2))await presentationTiming(file)
