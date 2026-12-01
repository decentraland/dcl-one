import assert from 'node:assert/strict'
import {runSousa} from './sousa-native.mjs'
import {createHash} from 'node:crypto'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {basename,dirname,resolve} from 'node:path'

export async function replaySousaInput(path,header,frames,data,{recordRightRig=false}={}) {
  const packets=JSON.parse(await readFile(path.replace(/\.jsonl$/,'.worker.json'),'utf8'))
  const events=[]
  let ticks=0
  for (const [,end,steps,right,fwd] of packets) {
    assert.equal(end,ticks+steps,'Missing Godot worker input')
    if (events.at(-1)?.right!==right || events.at(-1)?.fwd!==fwd)
      events.push({t:ticks/60,right,fwd})
    ticks=end
  }
  assert(ticks>=Math.round(header.extra.duration*60))
  const folder=resolve(dirname(path),'godot',basename(path,'.jsonl'))
  await mkdir(folder,{recursive:true})
  const scenario=resolve(folder,'input.json'), trace=resolve(folder,'native.jsonl')
  await writeFile(scenario,JSON.stringify({format:1,fps:60,camera_yaw:0,duration:ticks/60,
    settle:header.extra.settle,events}))
  const native=resolve(import.meta.dirname,'../../.local/sousa-reference')
  const script=recordRightRig ? 'sousa-skin-trace.gd' : 'sousa-turn-baseline.gd'
  const args=['--headless','--fixed-fps','60','--path',resolve(native,'godot-motion-matching-demo-master'),
    '--script',resolve(import.meta.dirname,script),'--',scenario,trace,'flat']
  runSousa(args,trace)
  const bytes=await readFile(trace)
  const rows=bytes.toString().trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(rows.length,ticks+1)
  let sent=-1
  const indices=frames.map(frame=>{
    const put=frame.extra.stage?.reply?.relay?.b_put
    if(put!=null)while(sent+1<packets.length && packets[sent+1][0]<put+1)sent++
    return sent<0 ? 0 : packets[sent][1]
  })
  assert(sent>=0,'Missing CRDT reply timestamps')
  const lastRenderedTick=indices.at(-1)
  let age=0,last=-1,maxPhase=0,maxYaw=0,trailingMismatches=0
  for (const [,end,,,,take,time,yaw] of packets) {
    const row=rows[end], clip=data.clips[take]
    // The console flush can contain ticks executed after the recorder stopped.
    // Preserve them in the raw trace and count them separately from the clip under test.
    if(end>lastRenderedTick){
      if(!row.selected_clip.endsWith('/'+clip.name))trailingMismatches++
      continue
    }
    assert(row.selected_clip.endsWith('/'+clip.name),'Original Godot selected a different take at '+end)
    if(row.selection_count!==last) {
      age=end
      while(age>0 && rows[age-1].selection_count===row.selection_count)age--
      last=row.selection_count
    }
    const phase=Math.min(clip.duration,row.selected_time+(end-age+(age===0 ? Math.round(header.extra.settle*60)-1 : 0))/60)
    maxPhase=Math.max(maxPhase,Math.abs(phase-time))
    maxYaw=Math.max(maxYaw,Math.abs(Math.atan2(Math.sin(yaw-row.visual_yaw),Math.cos(yaw-row.visual_yaw))))
  }
  assert(maxPhase<1/60 && maxYaw<Math.PI/180,'Godot worker phase or facing diverged')
  await writeFile(resolve(folder,'player-native-ticks.json'),JSON.stringify(indices))
  return {rows,indices,worker:{ticks,packets:packets.length,lastRenderedTick,trailingMismatches,maxPhaseMs:1000*maxPhase,maxYawDeg:maxYaw*180/Math.PI,
    nativeHash:createHash('sha256').update(bytes).digest('hex')}}
}
