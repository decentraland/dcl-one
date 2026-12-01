import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const [directory, output, scenario = 'side-jog'] = process.argv.slice(2)
if (!output) throw Error('Pass the game capture directory and the .mp4 path')
const args = ['-loglevel','error','-y']
const filters = []
const modes = [
  ['simple','Simple Motion Matching'], ['classic','Holden Classic'], ['learned','Holden Learned'],
  ['ponton','Ponton ExampleThirdPerson'], ['voxell','Voxell BruteForce KNN'],
].filter(([mode]) => existsSync(join(directory, mode+'-'+scenario+'.webm')))
if (modes.length < 2) throw Error('Capture at least two modes with --video and --case='+scenario)
for (const [i,[mode,title]] of modes.entries()) {
  const base = join(directory, mode+'-'+scenario)
  const [header,...rows] = readFileSync(base+'.jsonl','utf8').trim().split('\n').map(JSON.parse)
  const time = rows.find(row=>row.in?.right<0).t
  const epoch = JSON.parse(readFileSync(base+'.video.json','utf8')).startedAt
  const start = (Date.parse(header.started_utc)-epoch)/1000+time-.4
  args.push('-i',base+'.webm')
  const label = `drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='${title}':x=12:y=12:fontsize=20:fontcolor=white:box=1:boxcolor=black@.72`
  filters.push(`[${i}:v]trim=start=${start}:duration=1.8,setpts=PTS-STARTPTS,crop=ih*.88:ih*.72:iw*.22:ih*.24,scale=352:288,setsar=1,fps=30,${label}[p${i}]`)
}
const inputLabel = (key, enable) => `drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='${key}':x=12:y=h-39:fontsize=24:fontcolor=white:box=1:boxcolor=black@.72:enable='${enable}'`
const columns = modes.length === 4 ? 2 : 3
const layout = modes.map((_,i) => (i%columns)*352 + '_' + Math.floor(i/columns)*288).join('|')
const panes = modes.map((_,i) => '[p'+i+']').join('')
filters.push(panes+`xstack=inputs=${modes.length}:layout=${layout}:fill=black:shortest=1,`
  +inputLabel('D','lt(t,0.4)')+','+inputLabel('A','gte(t,0.4)')+'[out]')
const result = spawnSync('ffmpeg',[...args,'-filter_complex',filters.join(';'),'-map','[out]',
  '-c:v','libx264','-crf','18','-pix_fmt','yuv420p','-movflags','+faststart',output],{stdio:'inherit',windowsHide:true})
if (result.status !== 0) throw Error('Could not render comparison')
