import assert from 'node:assert/strict'
import { access, readFile, readdir, writeFile } from 'node:fs/promises'
import { lateralReversals } from './lateral-reversals.mjs'
import {godotCameraCircle} from './camera-circle.mjs'
import { runSousa } from './sousa-native.mjs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const folder = new URL('../../.local/sousa-port-data/',import.meta.url)
const load = file => readFile(new URL(file,folder))
const meta = JSON.parse(await load('samples.json'))
const packed = await build({entryPoints:[fileURLToPath(new URL('../../references/sousa.ts',import.meta.url))],
  bundle:true,write:false,format:'esm',platform:'node'})
const {sousaPlayer,sousaSearch} = await import('data:text/javascript;base64,'+Buffer.from(packed.outputFiles[0].contents).toString('base64'))
const typed = async (file,Type) => {
  const bytes = await load(file)
  return new Type(bytes.buffer,bytes.byteOffset,bytes.byteLength/Type.BYTES_PER_ELEMENT)
}
const features = await typed('features.bin',Float32Array)
const choices = await typed('clips.bin',Int32Array)
const times = await typed('times.bin',Float32Array)
const tree = await typed('tree.bin',Int32Array)
const samples = await load('samples.bin')
const search = sousaSearch(meta,features,tree)
const width = meta.weight.length
const query = new Float32Array(width)
function cost(row) {
  let sum=0
  for (let i=0;i<width;i++) sum+=(query[i]-features[row*width+i])**2*meta.weight[i]
  return sum
}
for (let row=0;row<meta.rows;row+=29) {
  const a=features.subarray(row*width,(row+1)*width)
  const b=features.subarray((row+1)*width,(row+2)*width)
  for (let i=0;i<width;i++) query[i]=.71*a[i]+.29*b[i]
  const found=cost(search(query))
  for (let i=0;i<meta.rows;i++) assert(found<=cost(i)+1e-8, 'Tree skipped closer source pose')
}

const events = {up:[0,1], down:[0,-1], left:[1,0], right:[-1,0], '':[0,0]}
const cases = ['running-turns','reversal','reversal-long-stop','circle-keys'].map(name=>({name,settle:60}))
const scenarioFolder = process.argv[2]
const native = fileURLToPath(new URL('../../.local/sousa-reference/',import.meta.url))
function record(source,id) {
  const args=['--headless','--fixed-fps','60',
    '--path',resolve(native,'godot-motion-matching-demo-master'),'--script',
    fileURLToPath(new URL('./sousa-turn-baseline.gd',import.meta.url)),'--',source,resolve(native,'flat-'+id+'.jsonl'),'flat']
  runSousa(args,resolve(native,'flat-'+id+'.jsonl'))
}
for(const {name} of cases) {
  const exists=await access(resolve(native,'flat-'+name+'.jsonl')).then(()=>true,()=>false)
  if(!exists || scenarioFolder) record(name,name)
}
if (scenarioFolder) {
  const files=scenarioFolder==='--lateral' ? [] : (await readdir(scenarioFolder))
    .filter(name=>name.endsWith('__fps60.json')).map(file=>resolve(scenarioFolder,file))
  const generated=scenarioFolder==='--lateral'?lateralReversals:[...lateralReversals,godotCameraCircle()]
  for (const scenario of generated) {
    const path=resolve(native,scenario.id+'.json')
    await writeFile(path,JSON.stringify(scenario))
    files.push(path)
  }
  for (const source of files) {
    const {id,settle} = JSON.parse(await readFile(source,'utf8'))
    assert(/^[\w.-]+$/.test(id))
    record(source,id)
    cases.push({name:id,settle:Math.round(settle*60)})
  }
}
for (const {name,settle} of cases) {
  const reference = (await readFile(new URL('../../.local/sousa-reference/flat-'+name+'.jsonl',import.meta.url),'utf8'))
    .trim().split('\n').map(JSON.parse)
  const player = sousaPlayer(meta,features,choices,times,tree,samples)
  player.reset()
  for(let i=0;i<settle;i++) player.step(0,0)
  const rows=[]
  let phaseStart=0
  for (const native of reference) {
    assert(player.state.every(Number.isFinite))
    const [x,z,yaw,vx,vz,take] = player.state
    const feet = ['LeftFoot','RightFoot','LeftToes','RightToes'].map(bone=>{
      const i=7+3*meta.rig.findIndex(joint=>joint.name===bone)
      const [bx,by,bz]=player.state.subarray(i,i+3)
      const [nx,ny,nz]=native.bones_world[bone]
      const [rx,ry,rz]=native.position
      return Math.hypot(bx-x-(nx-rx),by-(ny-ry),bz-z-(nz-rz))
    })
    const yawError=Math.atan2(Math.sin(yaw-native.visual_yaw),Math.cos(yaw-native.visual_yaw))
    if (rows.length && native.selection_count!==reference[rows.length-1].selection_count) phaseStart=native.tick
    const phase = native.selected_time + (native.tick-phaseStart+(phaseStart===0 ? settle-1 : 0))/60
    const end=meta.clips.find(c=>native.selected_clip.endsWith('/'+c.name)).duration
    rows.push({x,z,vx,vz,clip:meta.clips[take].name,feet,yawError,phaseError:Math.abs(player.clipTime-Math.min(phase,end))})
    player.step(...(native.stick ?? events[native.next_input]))
  }
  assert(Math.max(...rows.map(row=>Math.hypot(row.vx,row.vz)))>1)
  const lateral=name.startsWith('side-')
  const edge = name==='reversal' || lateral ? 90 : 180
  const key = name==='reversal' ? 'vz' : 'vx'
  const reversed = rows.findIndex((row,i)=>i>edge && Math.sign(row[key])!==Math.sign(rows[edge][key]))
  const axis = key==='vz' ? 2 : 0
  const delta = i=>reference[i].position[axis]-reference[i-1].position[axis]
  const nativeReversed = reference.findIndex((_,i)=>i>edge && Math.sign(delta(i))!==Math.sign(delta(edge)))
  const reversal = name==='reversal' || name==='running-turns' || lateral
  if(reversal) assert.equal(reversed,nativeReversed)
  const rms = a=>Number(Math.sqrt(a.reduce((s,e)=>s+e*e,0)/a.length).toFixed(2))
  const sameClip=rows.filter((row,i)=>reference[i].selected_clip.endsWith('/'+row.clip)).length
  const feetRmsCm=rms(rows.flatMap(row=>row.feet.map(x=>x*100)))
  const yawRmsDeg=rms(rows.map(row=>row.yawError*180/Math.PI))
  const maxPhaseFrames=Math.max(...rows.map(r=>r.phaseError))*60
  console.log(JSON.stringify({name,sampled:rows.length,sameClip,feetRmsCm,yawRmsDeg,maxPhaseFrames:+maxPhaseFrames.toFixed(2)}))
  assert.equal(sameClip,rows.length,name+' different native clip')
  assert(maxPhaseFrames<1 && feetRmsCm<1 && yawRmsDeg<1,name+' native pose, heading or cursor diverged')
}
