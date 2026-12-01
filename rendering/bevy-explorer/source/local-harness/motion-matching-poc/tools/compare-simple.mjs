import { spawnSync } from 'node:child_process'
import { readFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Run from the PoC directory. Put the input edge at the same screen time in each column.
const [native, before, replay, live, destination] = process.argv.slice(2).map(path => resolve(path))
if (!destination) throw Error('Pass native frame directory, Flow, reference replay, live capture, output directory')
mkdirSync(destination, { recursive: true })
const args = ['-loglevel', 'error', '-y', '-framerate', '60', '-start_number', '1', '-i', join(native,'reverse-4-%d.png'),
  '-framerate','60','-start_number','1','-i',join(native,'reverse-5-%d.png')]
const labels = ['Simple native', 'Bevy - old Flow', 'Bevy - source replay', 'Bevy - live search']
const decorate = (i) => `drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='${labels[i]}':x=9:y=8:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.7`
const chain = ['[0:v]trim=start=1.15,setpts=PTS-STARTPTS[a]', '[1:v]trim=end=1.45,setpts=PTS-STARTPTS[b]',
  `[a][b]concat=n=2:v=1:a=0,crop=248:186:218:112,scale=320:240,fps=30,setsar=1,${decorate(0)}[p0]`]
for (const [i, dir] of [before,replay,live].entries()) {
  const base = join(dir,'side-jog')
  const rows = readFileSync(base+'.jsonl','utf8').trim().split('\n').map(JSON.parse)
  const input = rows.find(r=>r.type==='frame' && r.in.right < 0)
  const start = (Date.parse(rows[0].started_utc) - JSON.parse(readFileSync(base+'.video.json')).startedAt)/1000 + input.t-.35
  args.push('-i',base+'.webm')
  chain.push(`[${i+2}:v]trim=start=${start}:duration=1.8,setpts=PTS-STARTPTS,fps=30,crop=ih*.69:ih*.5175:iw*.425-ih*.345:ih*.29,scale=320:240,setsar=1,${decorate(i+1)}[p${i+1}]`)
}
chain.push("[p0][p1][p2][p3]hstack=inputs=4:shortest=1,drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='D':x=12:y=h-30:fontsize=22:fontcolor=white:box=1:boxcolor=black@.8:enable='lt(t,0.35)',drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='A':x=12:y=h-30:fontsize=22:fontcolor=white:box=1:boxcolor=black@.8:enable='gte(t,0.35)',split[full][half]",
  "[full]setpts=PTS-STARTPTS[regular]", "[half]setpts=2*(PTS-STARTPTS),fps=30,drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='0.5x':x=w-65:y=h-30:fontsize=20:fontcolor=white:box=1:boxcolor=black@.8[slow]",
  '[regular][slow]concat=n=2:v=1:a=0[out]')
const result = spawnSync('ffmpeg',[...args,'-filter_complex',chain.join(';'),'-map','[out]','-c:v','libx264','-crf','18','-pix_fmt','yuv420p','-movflags','+faststart',join(destination,'jog-reversal.mp4')], {stdio:'inherit', windowsHide:true})
if (result.status !== 0) throw Error('Unable to produce the synchronized comparison')
