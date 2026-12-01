// Pair native Unity screenshots and real Bevy canvas frames on the input clock.
import { execFileSync } from 'node:child_process'
import { access,mkdir,readFile,writeFile } from 'node:fs/promises'
import { relative,resolve } from 'node:path'

const local=resolve(import.meta.dirname,'../../.local')
const dir=resolve(local,process.argv[2]??'arcade-visual-emm-paired')
const mode=process.argv[3]??'emm'
const scenario=process.argv[4]??'turn180-full-run-W'
const basename=mode+'-'+scenario
const [head,...trace]=(await readFile(resolve(dir,basename+'.jsonl'),'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const clock=JSON.parse(await readFile(resolve(dir,basename+'.video.json')))
const offset=(Date.parse(head.started_utc)-clock.startedAt)/1000
const movie=resolve(dir,basename+'.webm'), dest=resolve(dir,scenario==='orpan-turn-in-place'?'paired-360':
  scenario==='voxell-running-turns'?'paired-lateral':mode==='voxell' && scenario==='turn90-full-run-W'?'paired-90-reselection':'paired-turn')
await mkdir(dest,{recursive:true})
function run(args) {
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y',...args],{windowsHide:true})
}
const timestamps=execFileSync('ffprobe',['-v','error','-show_entries','frame=best_effort_timestamp_time',
  '-of','csv=p=0',movie],{encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/).map(Number)
let turnTime=scenario==='voxell-running-turns'?3:mode==='voxell' && scenario==='turn90-full-run-W'?122/60:1.5
const captures={
  voxell:[-4,0,4,8,16,32].map(offset=>{
    const i=turnTime*60+offset
    return [i/60,'voxell-parity/'+scenario+'/tick'+String(i).padStart(3,'0')+'.png']
  }),
  emm:[1.48,1.58,1.68,1.8,2,2.4].map((t,j)=>[t,'emm-visual-turn/'+String(j+2).padStart(2,'0')+'.png']),
  ponton:[1.48,1.58,1.68,1.8,2,2.4].map((t,j)=>[t,'ponton-default/'+String(j+2).padStart(2,'0')+'.png']),
  sousa:[88,92,98,103,112,125].map(i=>[i/60,'sousa-skin/visual.jsonl.'+String(i).padStart(3,'0')+'.png']),
  carousel:[125,129,133,139,149,163].map(i=>[i/50-1,'carousel-visual/turn180-full-run-W-'+i+'.png']),
  o3de:[86,90,94,98,106,118].map(i=>[i/60,'o3de-native/visual/turn180-full-run-W.csv.tick'+String(i).padStart(3,'0')+'.png']),
  orpan:(scenario==='orpan-turn-in-place'?[89,105,124,151,181,225]:[88,92,98,103,112,125]).map(i=>[i/60,'orpan-render/'+scenario+'-'+i+'.png']),
}
if(!captures[mode]) throw Error('Unknown recorded reference '+mode)
if(mode==='voxell'){
  const oracle=resolve(dir,'voxell-rust',scenario)
  let aligned
  try{aligned=JSON.parse(await readFile(resolve(dir,basename+'.actual-native.json')))}
  catch(e){if(e.code!=='ENOENT')throw e}
  if(aligned){
    const frames=trace.filter(r=>r.type==='frame')
    if(aligned.length!==frames.length)throw Error('Voxell frame/worker capture lengths differ')
    const {frames:native}=JSON.parse(await readFile(resolve(oracle,'trace.json')))
    let edge=native.findIndex(n=>scenario==='voxell-running-turns'?n.right<-.5:
      scenario==='turn90-full-run-W'?n.right>.5:n.fwd<-.5)
    if(edge<0)throw Error('Native replay never received the selected turn')
    if(scenario==='turn90-full-run-W'){
      const reselect=native.findIndex((n,i)=>i>edge && n.pose_chunk===native[i-1].pose_chunk &&
        Math.abs(n.sampled_time-native[i-1].sampled_time)>.15)
      if(reselect>=0)edge=reselect
    }
    const closest=target=>aligned.reduce((best,n,i)=>
      Math.abs(n.tick-target)<Math.abs(aligned[best].tick-target)?i:best,0)
    turnTime=frames[closest(edge)].t
    const indexes=[-4,0,4,8,16,32].map(delta=>closest(edge+delta))
    const ticks=[...new Set(indexes.map(i=>aligned[i].tick))]
    const pics=resolve(oracle,'pictures')
    const pic=t=>resolve(pics,'tick'+String(t).padStart(3,'0')+'.png')
    let missing=false
    for(const tick of ticks)try{await access(pic(tick))}catch(e){if(e.code!=='ENOENT')throw e;missing=true}
    if(missing){
      const app=resolve(local,'voxell-upstream')
      execFileSync(resolve(app,'target/debug/parity_replay.exe'),[resolve(oracle,'input.json'),pics,'--ticks',ticks.join(',')],
        {cwd:app,env:{...process.env,BEVY_ASSET_ROOT:app},timeout:90000,windowsHide:true,stdio:'ignore'})
    }
    captures.voxell=indexes.map(i=>[frames[i].t,relative(local,pic(aligned[i].tick)),aligned[i].tick])
  }
}
function voxellCrop(path){
  const w=320,h=180
  const rgb=execFileSync('ffmpeg',['-v','error','-i',path,'-vf',`scale=${w}:${h}`,'-pix_fmt','rgb24',
    '-frames:v','1','-f','rawvideo','-'],{windowsHide:true})
  let left=w,right=0,top=h,bottom=0
  // The native mannequin is white. Exclude the inspector and the colour gizmos.
  for(let y=5;y<h-4;y++)for(let x=70;x<w;x++){
    const i=3*(w*y+x)
    if(Math.min(rgb[i],rgb[i+1],rgb[i+2])<180)continue
    left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y)
  }
  if(right<=left || bottom<=top)throw Error('Missing native Voxell mannequin in '+path)
  const side=Math.min(.85,Math.max(.38,(bottom-top)/h+.16))
  return `crop=ih*${side}:ih*${side}:iw*${(left+right)/(2*w)}-ow/2:ih*${(top+bottom)/(2*h)+.025}-oh/2,scale=300:300`
}
const entries=[], native=[],bevy=[]
for(const [j,[t,path,workerTick]] of captures[mode].entries()) {
  const row=trace.filter(r=>r.type==='frame').reduce((a,b)=>Math.abs(b.t-t)<Math.abs(a.t-t)?b:a)
  const epoch=row.extra.stage?.E
  const target=epoch===undefined?offset+t:(epoch-clock.startedAt)/1000
  const frame=timestamps.reduce((best,p,i)=>Math.abs(p-target)<Math.abs(timestamps[best]-target)?i:best,0)
  const clip=row.extra.anim[0]?.clip
  entries.push({nativeTime:workerTick===undefined?t:workerTick/60,capturedTime:timestamps[frame]-offset,
    playerTraceTime:t,workerTick,nativeFile:path,videoFrame:frame,videoErrorMs:(timestamps[frame]-target)*1000,
    playerClock:epoch===undefined?'relative trace time':'stage.E',clip})
  const label='t = '+Math.round((t-turnTime)*1000)+' ms'
  const title=(name)=>"drawtext=fontfile=/Windows/Fonts/arial.ttf:text='"+name+"':x=8:y=6:fontsize=15:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=3"
  const original=resolve(dest,'unity-'+j+'.jpg'),port=resolve(dest,'bevy-'+j+'.jpg')
  const fit=mode==='voxell'?voxellCrop(resolve(local,path)):mode==='o3de'?'crop=ih*.42:ih*.42:iw*.52-ih*.21:0,scale=300:300':
    mode==='carousel'?'scale=300:300:force_original_aspect_ratio=decrease,pad=300:300:(ow-iw)/2:(oh-ih)/2':
    'crop=ih:ih:(iw-ih)/2:0,scale=300:300'
  const engine=mode==='voxell'?'Voxell':mode==='sousa'?'Godot':mode==='o3de'?'O3DE':mode==='orpan'?'OrpanAp':'Unity'
  run(['-i',resolve(local,path),'-vf',fit+','+title(engine+'   '+label),'-frames:v','1',original])
  run(['-i',movie,'-vf','select=eq(n\\,'+frame+'),crop=iw*.50:ih*.63:iw*.17:ih*.24,scale=300:300:force_original_aspect_ratio=decrease,pad=300:300:(ow-iw)/2:(oh-ih)/2,'+
    title('Bevy   '+label),'-frames:v','1',port])
  native.push(original);bevy.push(port)
}
const inputs=[...native,...bevy].flatMap(p=>['-i',p])
run([...inputs,'-filter_complex','[0:v][1:v][2:v][3:v][4:v][5:v]hstack=6[a];[6:v][7:v][8:v][9:v][10:v][11:v]hstack=6[b];[a][b]vstack=2',
  '-frames:v','1',resolve(dest,'comparison.jpg')])
await writeFile(resolve(dest,'samples.json'),JSON.stringify(entries,null,2))
