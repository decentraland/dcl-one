// Exercise the staged SDK solvers with a fixed input schedule. GPU cost belongs to the actual Explorer captures.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFile,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {performance} from 'node:perf_hooks'
import {build} from 'esbuild'

const local=resolve(import.meta.dirname,'../../.local')
const sceneName=process.env.MM_REFERENCE_SCENE??'references-scene'
assert(/^[a-z0-9-]+$/.test(sceneName),'Invalid reference scene name')
const scene=resolve(local,sceneName)
const stagedAssets=await readFile(resolve(scene,'src/reference-assets.ts'),'utf8')
const manifest=JSON.parse(stagedAssets.split('export default ')[1])
const modes=['simple','classic','learned','ponton','voxell','sousa','orpan','carousel','emm','o3de']
if (manifest.some(asset=>asset.name==='itsashn/itsashn.json')) modes.push('itsashn')
if (manifest.some(asset=>asset.name==='gasp/motion.json')) modes.push('gasp')
const mode=process.argv[2]
if(!mode) {
  // Keep the preceding controller's heap and garbage collection out of the next sample.
  const rows=modes.map(name=>JSON.parse(execFileSync(process.execPath,[fileURLToPath(import.meta.url),name],{encoding:'utf8',windowsHide:true})))
  const report=sceneName==='references-scene'?'controller-cpu.json':`controller-cpu-${sceneName}.json`
  await writeFile(resolve(local,report),JSON.stringify(rows,null,2))
  console.table(rows)
  process.exit(0)
}
assert(modes.includes(mode))
const data=new Map()
async function load(name) {
  const a=manifest.find(asset=>asset.name===name)
  assert(a,'Missing staged '+name)
  const chunks=await Promise.all(Array.from({length:a.chunks},(_,i)=>readFile(resolve(scene,'data',a.base+'-'+i+'.bin'))))
  data.set(name,Buffer.concat(chunks))
}
const cpp=['simple','classic','learned'].includes(mode)
const files={
  simple:['simple.db'],classic:['resources/database.bin'],
  learned:['resources/database.bin','resources/decompressor.bin','resources/stepper.bin','resources/projector.bin'],
  ponton:['JLData.mmpose','JLData.mmfeatures','JLData.mmskeleton'],
  voxell:['voxell.json'],sousa:['samples.json','features.bin','clips.bin','times.bin','tree.bin','samples.bin'].map(s=>'sousa/'+s),
  orpan:['orpan/meta.json','orpan/database.bin'],
  carousel:['carousel/meta.json','carousel/features.bin','carousel/poses.bin'],
  emm:['emm/meta.json','emm/poses.bin','emm/features.bin'],o3de:['o3de/meta.json','o3de/features.bin','o3de/poses.bin'],
  itsashn:['itsashn/itsashn.json','itsashn/itsashn.bin'],gasp:['gasp/motion.json','gasp/motion.bin'],
}[mode]
await Promise.all(files.map(load))
const array=i=>data.get(files[i])
const view=(i,Type)=>{const b=array(i);return new Type(b.buffer,b.byteOffset,b.byteLength/Type.BYTES_PER_ELEMENT)}
const f=i=>view(i,Float32Array),integer=i=>view(i,Int32Array)
const meta=()=>JSON.parse(array(0))
let player,t,coreHeapMiB
if(cpp) {
  const module=mode==='simple'?'simple':'holden'
  const create=(await import(pathToFileURL(resolve(scene,'src',module+'-core.mjs')))).default
  t=performance.now()
  const core=await create()
  if(mode!=='simple'){core.FS.mkdir('/resources');core._set_learned(Number(mode==='learned'))}
  for(const file of files)core.FS.writeFile('/'+file,data.get(file),{canOwn:true})
  assert.equal(core._initialize(),1)
  for(const file of files)core.FS.unlink('/'+file)
  coreHeapMiB=core.HEAPF32.byteLength/2**20
  player={state:core.HEAPF32.subarray(core._state()/4,core._state()/4+7),
    reset:()=>core._reset(0),step:(x,z)=>core._step(x,z,0,0,0)}
}else {
  const name=mode==='carousel'?'carousel-avatar':mode
  const code=await build({entryPoints:[resolve(scene,'src',name+'.ts')],bundle:true,write:false,format:'esm',platform:'node'})
  const api=await import('data:text/javascript;base64,'+Buffer.from(code.outputFiles[0].contents).toString('base64'))
  t=performance.now()
  switch(mode) {
    case 'ponton':player=api.pontonPlayer(api.pontonDatabase(array(0),array(1),array(2)));break
    case 'voxell':player=api.voxellPlayer(meta());break
    case 'sousa':player=api.sousaPlayer(meta(),f(1),integer(2),f(3),integer(4),array(5));break
    case 'orpan':player=api.orpanPlayer(meta(),array(1));break
    case 'carousel':player=api.carouselAvatar(meta(),f(1),array(2));break
    case 'emm':player=api.emmPlayer(api.emmDatabase(meta(),array(1),array(2)));break
    case 'o3de':player=api.o3dePlayer(meta(),f(1),array(2));break
    case 'itsashn':player=api.itsAshnPlayer(meta(),array(1));break
    case 'gasp':player=api.gaspPlayer(meta(),array(1));break
  }
}
const initMs=performance.now()-t,hz=mode==='carousel'?50:60
const ticks=[],switchTicks=[],resets=[],circle=[[0,1],[1,0],[0,-1],[-1,0],[0,1],[0,0]]
for(let pass=0;pass<4;pass++) {
  const start=performance.now()
  player.reset(0)
  resets.push(performance.now()-start)
  for(let i=0;i<8*hz;i++) {
    const [x,z]=circle[Math.min(5,Math.floor(i/hz))]
    const frame=player.state[5],selection=player.state[6],at=performance.now()
    if(mode==='orpan')player.step(x,-z,true)
    else if(mode==='carousel'||mode==='o3de')player.step(x,z,0)
    else player.step(x,z,false)
    const ms=performance.now()-at
    if(pass) {
      ticks.push(ms)
      if(cpp ? mode!=='learned' && Math.abs(player.state[5]-frame)>1 : player.state[6]!==selection)switchTicks.push(ms)
    }
  }
}
assert(player.state.every(Number.isFinite))
const round=v=>Number(v.toFixed(3))
const percentile=(a,p)=>a.length?round(a.toSorted((x,y)=>x-y)[Math.floor((a.length-1)*p)]):null
console.log(JSON.stringify({mode,hz,motionDataMiB:round([...data.values()].reduce((s,b)=>s+b.length,0)/2**20),coreHeapMiB,
  initMs:round(initMs),resetMs:percentile(resets,.5),ticks:ticks.length,meanTickMs:round(ticks.reduce((a,b)=>a+b,0)/ticks.length),
  p95Ms:percentile(ticks,.95),p99Ms:percentile(ticks,.99),p95SwitchMs:percentile(switchTicks,.95)}))
