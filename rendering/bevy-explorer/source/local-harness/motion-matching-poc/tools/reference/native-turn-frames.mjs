// Render original Unity/Godot poses at the simulation ticks actually visible in Bevy's video.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {basename,dirname,resolve} from 'node:path'
import {runSousa} from './sousa-native.mjs'

const path=resolve(process.argv[2]),folder=dirname(path),base=basename(path,'.jsonl'),mode=base.split('-')[0]
assert(['ponton','sousa'].includes(mode))
const godot=mode==='sousa', nativeFolder=resolve(folder,godot?'godot':'unity',base), gpu=resolve(nativeFolder,'pixels')
await mkdir(gpu,{recursive:true})
const fixture=resolve(nativeFolder,godot?'input.json':'actual-input.json')
const scenario=JSON.parse(await readFile(fixture))
const [header,...all]=(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const frames=all.filter(r=>r.type==='frame'),ticks=JSON.parse(await readFile(resolve(nativeFolder,'player-native-ticks.json')))
const clock=JSON.parse(await readFile(resolve(folder,base+'.video.json')))
const offset=(Date.parse(header.started_utc)-clock.startedAt)/1000
const movie=resolve(folder,base+'.webm')
const options={windowsHide:true,timeout:120000}
const times=execFileSync('ffprobe',['-v','error','-show_entries','frame=best_effort_timestamp_time',
  '-of','csv=p=0',movie],{...options,encoding:'utf8'}).trim().split(/\r?\n/).map(Number)
const closest=(values,value)=>values.reduce((best,x,i)=>Math.abs(x-value)<Math.abs(values[best]-value)?i:best,0)
const circle=header.scenario==='circle-camera'
const first=scenario.events.find(e=>Math.hypot(e.right,e.fwd)>.7)
assert(first,'No movement in native input')
const edgeEvent=scenario.events.find(e=>e.t>first.t && Math.hypot(e.right-first.right,e.fwd-first.fwd)>(circle ? .025 : .7))
assert(edgeEvent,'Missing change of direction')
const edge=Math.round(edgeEvent.t*60)
const samples=[],seen=new Set()
for (const [i,tick] of ticks.entries()) {
  if(tick<edge-6 || tick>edge+(circle?150:48) || tick===samples.at(-1)?.tick)continue
  const stage=frames[i].extra.stage?.E
  const target=Number.isFinite(stage)?(stage-clock.startedAt)/1000:frames[i].t+offset
  const video=closest(times,target)
  if(seen.has(video))continue
  seen.add(video)
  samples.push({tick,video,videoTimeErrorMs:1000*(times[video]-target)})
}
assert(samples.length>=6,'Too few distinct video frames near the turn')
const sequence=samples.map(s=>s.tick).join(',')
const local=resolve(import.meta.dirname,'../../.local')
if(godot) {
  const project=resolve(local,'sousa-reference')
  const trace=resolve(gpu,'gpu.jsonl')
  runSousa(['--fixed-fps','60','--resolution','720x480',
    '--path',resolve(project,'godot-motion-matching-demo-master'),'--script',resolve(import.meta.dirname,'sousa-skin-trace.gd'),
    '--',fixture,trace,'flat'],trace,{...options,env:{...process.env,MM_PICTURE_TICKS:sequence}})
} else {
  execFileSync(resolve(local,'ponton-player/PontonReference.exe'),['-screen-fullscreen','0','-screen-width','720','-screen-height','480',
    '-parityScenario',fixture,'-parityOutput',gpu,'-parityPictureTicks',sequence,'-logFile',resolve(gpu,'unity.log')],{...options,windowsHide:false})
}
const jsonLines=async name=>(await readFile(name,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const [original,screen]=godot ? await Promise.all([jsonLines(resolve(nativeFolder,'native.jsonl')),jsonLines(resolve(gpu,'gpu.jsonl'))]) :
  await Promise.all([nativeFolder,gpu].map(async dir=>JSON.parse(await readFile(resolve(dir,'trace.json'))).frames))
assert.equal(original.length,screen.length,'Graphics run pace differs from original oracle')
if(godot) execFileSync(process.execPath,[resolve(import.meta.dirname,'sousa-skin-test.mjs'),resolve(gpu,'gpu.jsonl'),
  String(Math.round(scenario.settle*60)),resolve(gpu,'shoe-soles.json')],options)
function joeCrop(image){
  const w=180,h=120, rgb=execFileSync('ffmpeg',['-v','error','-i',image,'-vf','scale=180:120','-f','rawvideo','-pix_fmt','rgb24','-'],options)
  let x0=w,x1=0,y0=h,y1=0,dark=0
  for(let y=4;y<h-4;y++)for(let x=14;x<w-14;x++) {
    const n=3*(x+y*w)
    if(Math.max(rgb[n],rgb[n+1],rgb[n+2])>65)continue
    dark++
    x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y)
  }
  assert(x1>x0 && y1>y0 && dark<(w-28)*(h-8)*.6,'Missing original Joe or blank Unity render')
  const side=Math.min(1,Math.max(.24,(y1-y0+.07*h)/h))
  return 'crop=ih*'+side+':ih*'+side+':iw*'+(x0+x1)/(2*w)+'-ow/2:ih*'+(y0+y1)/(2*h)+'-oh/2'
}
const ff=args=>execFileSync('ffmpeg',['-v','error','-y',...args],options)
const title=s=>"drawtext=fontfile=/Windows/Fonts/arial.ttf:text='"+s+"':x=6:y=5:fontsize=15:fontcolor=white:box=1:boxcolor=black@0.7"
for (const sample of samples) {
  const {tick,video}=sample,a=original[tick],b=screen[tick]
  if(godot){
    assert.equal(a.selected_clip,b.selected_clip);assert(Math.abs(a.selected_time-b.selected_time)<1e-4)
    assert(Math.abs(a.bones_world.LeftToes[1]-b.bones_world.LeftToes[1])<.001)
  } else {
    assert.equal(a.pose,b.pose);assert(Math.abs(a.leftToe.y-b.leftToe.y)<.001)
  }
  const id=String(tick).padStart(3,'0'),photo=resolve(gpu,godot?'gpu.jsonl.'+id+'.png':'tick'+id+'.png')
  const crop=godot?'crop=ih*.94:ih*.94:(iw-ow)/2:(ih-oh)/2':joeCrop(photo)
  const ms=Math.round((tick-edge)*1000/60)
  const aFilter=crop+',scale=320:320,'+title((godot?'Godot':'Unity')+'   '+ms+' ms')
  const bFilter='select=eq(n\\,'+video+'),crop=ih*.51:ih*.51:iw*.425-ow/2:ih*.58-oh/2,scale=320:320,'+title('Bevy   tick '+tick)
  sample.file='pair-'+id+'.jpg'
  ff(['-i',photo,'-i',movie,'-filter_complex','[0:v]'+aFilter+'[a];[1:v]'+bFilter+'[b];[a][b]hstack=2[v]',
    '-map','[v]','-frames:v','1',resolve(gpu,sample.file)])
}
const chosen=(circle?[0,28,57,85,113,142]:[-4,0,4,9,18,32]).map(n=>samples[closest(samples.map(s=>s.tick),edge+n)])
ff([...chosen.flatMap(s=>['-i',resolve(gpu,s.file)]),'-filter_complex',chosen.map((_,i)=>'['+i+':v]scale=500:250[v'+i+']').concat(
  '[v0][v1][v2][v3][v4][v5]xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0[v]').join(';'),
  '-map','[v]','-frames:v','1',resolve(gpu,'comparison.jpg')])
await writeFile(resolve(gpu,'samples.json'),JSON.stringify({edge,samples},null,2))
console.log(JSON.stringify({pairs:samples.length,edge,output:gpu}))
