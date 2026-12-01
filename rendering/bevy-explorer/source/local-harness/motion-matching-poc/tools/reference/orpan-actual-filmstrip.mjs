// Pair OrpanAp's actual WebGL frame with the Bevy video frame that used its tick.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir,readFile,writeFile } from 'node:fs/promises'
import { basename,dirname,resolve } from 'node:path'
import { recordOrpanRig } from './orpan-native-rig.mjs'

const [input,checkout]=process.argv.slice(2)
assert(input?.endsWith('.jsonl') && checkout,'Pass a headed OrpanAp movement trace and LOCOMOTION checkout')
const stem=resolve(input).slice(0,-'.jsonl'.length)
const json=async file=>JSON.parse(await readFile(file,'utf8'))
const [header,...trace]=(await readFile(input,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const frames=new Map(trace.filter(r=>r.type==='frame').map(r=>[r.i,r]))
const packets=await json(stem+'.worker.json')
const { viewportFrameTicks }=await json(stem+'.native-rig-report.json')
const nativeFolder=resolve(dirname(stem),'orpan',basename(stem)), pixels=resolve(nativeFolder,'pixels')
await mkdir(pixels,{recursive:true})
const rotation=header.scenario==='orpan-turn-in-place'
const move=packets.find(row=>Math.hypot(row[3],row[4])>.7)
const change=packets.find(row=>rotation?row[12]!==0:
  move&&Math.hypot(row[3],row[4])>.7&&Math.hypot(row[3]-move[3],row[4]-move[4])>.7)
assert(change,'No turn input reached the controller')
const edge=change[1]-change[2]
const nearest=(values,to,key)=>values.reduce((best,row)=>Math.abs(key(row)-to)<Math.abs(key(best)-to)?row:best)
const deltas=rotation ? [-6,0,33,67,101,135] : [-4,0,4,9,18,32]
const choices=[...new Map(deltas.map(delta=>{
  const row=nearest(viewportFrameTicks,edge+delta,x=>x.tick)
  return [row.tick,row]
})).values()]
assert(choices.length>=6,'Too few distinct viewport ticks')
const original=await json(resolve(nativeFolder,'native-rig.json'))
const rendering=await recordOrpanRig(pixels,checkout,packets,header.extra.settle,choices.map(x=>x.tick))
assert.deepEqual(rendering.rows,original.rows,'Native WebGL rig changed between trace and screenshot runs')
const video=stem+'.webm', clock=await json(stem+'.video.json')
const timestamp=execFileSync('ffprobe',['-v','error','-show_entries','frame=best_effort_timestamp_time',
  '-of','csv=p=0',video],{windowsHide:true,encoding:'utf8'}).trim().split(/\r?\n/).map(Number)
assert(timestamp.length>1)
const ff=(...args)=>execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y',...args],{windowsHide:true})
const label=value=>"drawtext=fontfile=/Windows/Fonts/arial.ttf:text='"+value+"':x=8:y=6:fontsize=15:fontcolor=white:box=1:boxcolor=black@0.7"
const samples=[]
for (const {frame,tick} of choices) {
  const row=frames.get(frame)
  const wall=Number.isFinite(row.extra.stage?.E)?row.extra.stage.E:Date.parse(header.started_utc)+row.t*1000
  const target=(wall-clock.startedAt)/1000
  const selected=nearest(timestamp.map((t,i)=>({t,i})),target,s=>s.t)
  const reference="crop=ih*.85:ih*.85:(iw-ow)/2:(ih-oh)/2,scale=300:300,"+label('OrpanAp  tick '+tick)
  const port='select=eq(n\\,'+selected.i+'),crop=iw*.55:ih*.72:iw*.27:ih*.16,'+
    'scale=300:300:force_original_aspect_ratio=decrease,pad=300:300:(ow-iw)/2:(oh-ih)/2,'+label('Bevy  tick '+tick)
  const image='pair-'+String(tick).padStart(3,'0')+'.jpg'
  ff('-i',resolve(pixels,'tick-'+tick+'.png'),'-i',video,'-filter_complex',
    '[0:v]'+reference+'[a];[1:v]'+port+'[b];[a][b]hstack=2','-frames:v','1',resolve(pixels,image))
  samples.push({tick,frame,videoFrame:selected.i,videoErrorMs:1000*(selected.t-target),image})
}
const montage=samples.slice(0,6)
const labels=montage.map((_,i)=>'['+i+':v]scale=480:240[v'+i+']').join(';')
ff(...montage.flatMap(({image})=>['-i',resolve(pixels,image)]),'-filter_complex',
  labels+';[v0][v1][v2][v3][v4][v5]xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0',
  '-frames:v','1',resolve(pixels,'comparison.jpg'))
await writeFile(resolve(pixels,'samples.json'),JSON.stringify({edge,samples},null,2))
console.log(JSON.stringify({pairs:samples.length,maxVideoErrorMs:Math.max(...samples.map(x=>Math.abs(x.videoErrorMs))),pixels}))
