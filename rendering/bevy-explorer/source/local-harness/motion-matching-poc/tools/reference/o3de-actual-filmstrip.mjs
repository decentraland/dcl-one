// Pair native GPU pixels with the Bevy frame that received the closest solver tick.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir,readFile,readdir,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'

const dir=resolve(process.argv[2]),carousel=process.argv[3]==='--carousel',id=process.argv[4]??'turn180-full-run-W'
const base=resolve(dir,(carousel?'carousel-':'o3de-')+id),rate=carousel?50:60
const replay=resolve(dir,carousel?'unity':'game-launcher',id),gpu=carousel?resolve(replay,'pixels'):resolve(process.argv[3]??replay)
if(!carousel)assert((await readFile(resolve(replay,id+'.csv'))).equals(await readFile(resolve(gpu,id+'.csv'))),
  'Screenshot run differs from the native input replay')
const out=resolve(dir,carousel?'actual-'+id:'actual-turn')
await mkdir(out,{recursive:true})
const [header,...rows]=(await readFile(base+'.jsonl','utf8')).trim().split(/\r?\n/).map(JSON.parse)
const frames=rows.filter(r=>r.type==='frame')
const ticks=JSON.parse(await readFile(resolve(replay,'player-native-ticks.json'),'utf8'))
assert.equal(ticks.length,frames.length)
const scenario=JSON.parse(await readFile(resolve(replay,carousel?'input/scenario.json':'actual-input.json'),'utf8'))
const first=scenario.events.find(e=>e.right || e.fwd)
const turn=scenario.events.find(e=>(e.right || e.fwd) && (e.right!==first.right || e.fwd!==first.fwd))
const edge=Math.round((turn.t+(carousel?scenario.settle:0))*rate)
const recording=JSON.parse(await readFile(base+'.video.json','utf8'))
const offset=(Date.parse(header.started_utc)-recording.startedAt)/1000
const movie=base+'.webm'
const videoTimes=execFileSync('ffprobe',['-v','error','-show_entries','frame=best_effort_timestamp_time',
  '-of','csv=p=0',movie],{encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/).map(Number)
function closest(values,to){return values.reduce((best,t,i)=>Math.abs(t-to)<Math.abs(values[best]-to)?i:best,0)}
function ffmpeg(args){execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y',...args],{windowsHide:true})}
const title=text=>`drawtext=fontfile=/Windows/Fonts/arial.ttf:text='${text}':x=8:y=8:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=3`
const samples=[]
for(const shot of (await readdir(gpu)).filter(s=>s.endsWith('.png')).sort()){
  const tick=Number((carousel?/-(\d+)\.png$/:/\.tick(\d+)\.png$/).exec(shot)?.[1])
  assert(Number.isInteger(tick))
  const row=closest(ticks,tick),frame=frames[row]
  const handoff=carousel ? frames[row+1]?.extra.stage?.prev_handoff_end : undefined
  const targetTime=Number.isFinite(handoff) ? (handoff-recording.startedAt)/1000 : offset+frame.t
  const video=closest(videoTimes,targetTime)
  const image='pair-'+String(tick).padStart(3,'0')+'.jpg'
  const native=(carousel?'scale=360:360:force_original_aspect_ratio=decrease,pad=360:360:(ow-iw)/2:(oh-ih)/2':
    'crop=ih*4/9:ih*4/9:iw*.385:0,scale=360:360')+','+title((carousel?'Unity':'O3DE')+' tick '+tick+'   '+Math.round((tick-edge)*1000/rate)+' ms')
  const player="select=eq(n\\,"+video+"),crop=iw*.50:ih*.63:iw*.17:ih*.24,scale=360:360:force_original_aspect_ratio=decrease,pad=360:360:(ow-iw)/2:(oh-ih)/2,"+title('Bevy tick '+ticks[row])
  ffmpeg(['-i',resolve(gpu,shot),'-i',movie,'-filter_complex',`[0:v]${native}[a];[1:v]${player}[b];[a][b]hstack=2[v]`,
    '-map','[v]','-frames:v','1',resolve(out,image)])
  samples.push({nativeTick:tick,bevyTick:ticks[row],rowIndex:row,videoFrame:video,
    renderHandoffMs:handoff,videoErrorMs:1000*(videoTimes[video]-targetTime),image})
}
assert(samples.length,'Missing native GPU screenshots')
const selected=[-4,0,4,8,16,28].map(delta=>samples[closest(samples.map(s=>s.nativeTick),edge+delta)])
const filters=selected.map((_,i)=>`[${i}:v]scale=540:270[v${i}]`).concat('[v0][v1][v2][v3][v4][v5]xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0[v]')
ffmpeg([...selected.flatMap(s=>['-i',resolve(out,s.image)]),'-filter_complex',filters.join(';'),'-map','[v]','-frames:v','1',resolve(out,'comparison.jpg')])
await writeFile(resolve(out,'samples.json'),JSON.stringify({edge,samples},null,2))
console.log(JSON.stringify({pairs:samples.length,exactTicks:samples.filter(s=>s.nativeTick===s.bevyTick).length,
  maxTickDistance:Math.max(...samples.map(s=>Math.abs(s.nativeTick-s.bevyTick))),
  maxVideoDistanceMs:Math.max(...samples.map(s=>Math.abs(s.videoErrorMs)))}))
