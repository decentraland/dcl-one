import assert from 'node:assert/strict'
import {lateralReversals} from './lateral-reversals.mjs'
import {cameraCircle,cameraYawAt} from './camera-circle.mjs'
import {constants as fsFlags} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {access,copyFile,mkdir,readFile,readdir,rename,unlink,writeFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'

const local=resolve(import.meta.dirname,'../../.local')
const modes={simple:{folder:'simple',width:121,toes:[5,11],units:.01},classic:{folder:'holden',width:76,toes:[5,9],units:1}}
const resources=['database.bin','decompressor.bin','projector.bin','stepper.bin']
const cache=new Map()
export async function artifacts(mode){
  if(cache.has(mode))return cache.get(mode)
  const spec=modes[mode]
  assert(spec,'Unknown C++ reference mode')
  const dir=join(local,spec.folder+'-port-build')
  const cwd=mode==='simple'?dir:join(local,'holden-upstream')
  const exe=join(dir,spec.folder+'-port.exe'),module=join(dir,spec.folder+'-core.mjs')
  const dataFiles=mode==='simple'?['simple.db']:resources.map(name=>'resources/'+name)
  const hash=async file=>createHash('sha256').update(await readFile(file)).digest('hex')
  const hashes=Object.fromEntries(await Promise.all([['exe',exe],['sdkModule',module],...dataFiles.map(n=>[n,join(cwd,n)])]
    .map(async ([key,file])=>[key,await hash(file)])))
  const value={...spec,dir,cwd,exe,module,dataFiles,hashes}
  cache.set(mode,value)
  return value
}
const blobRoot=join(local,'cpp-native','runtime')
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
async function preserve(file,sha){
  assert(/^[a-f0-9]{64}$/.test(sha),'Invalid C++ oracle blob digest')
  const path=join(blobRoot,sha)
  try {await access(path);return path} catch(e){if(e.code!=='ENOENT')throw e}
  const temp=path+'.'+randomUUID()+'.tmp'
  await copyFile(file,temp)
  assert.equal(digest(await readFile(temp)),sha,'C++ oracle changed during capture')
  try{await rename(temp,path)}catch(e){await unlink(temp);if(!['EPERM','EEXIST','EACCES'].includes(e.code))throw e}
  return path
}
async function archiveRuntime(spec){
  await mkdir(blobRoot,{recursive:true})
  await preserve(spec.exe,spec.hashes.exe)
  for(const name of spec.dataFiles)await preserve(join(spec.cwd,name),spec.hashes[name])
}
export async function replayRuntime(mode,expected){
  const current=await artifacts(mode)
  if(!expected)return current
  const names=['exe',...current.dataFiles]
  if(names.every(n=>current.hashes[n]===expected[n]))return current
  if(mode==='classic'){
    // Preserve captures made before optional neural loading was split out.
    const previous=join(local,'holden-eager-comparison','holden-port.exe')
    try{
      if(digest(await readFile(previous))===expected.exe && current.dataFiles.every(n=>current.hashes[n]===expected[n]))
        await archiveRuntime({...current,exe:previous,hashes:expected})
    }catch(e){if(e.code!=='ENOENT')throw e}
  }
  const key=digest(names.map(n=>expected[n]).join(' '))
  const cwd=join(blobRoot,'run-'+key),exe=join(cwd,'native.exe')
  for(const name of names){
    const hash=expected[name]
    assert(/^[a-f0-9]{64}$/.test(hash),'Invalid pinned C++ fingerprint')
    const source=join(blobRoot,hash),target=name==='exe'?exe:join(cwd,name)
    assert.equal(digest(await readFile(source)),hash,'Damaged archived C++ runtime')
    await mkdir(dirname(target),{recursive:true})
    try{await copyFile(source,target,fsFlags.COPYFILE_EXCL)}catch(e){if(e.code!=='EEXIST')throw e}
  }
  return {...current,cwd,exe,hashes:expected}
}
export async function nativeReplay(mode,events,expected,{learned=false}={}){
  const spec=await replayRuntime(mode,expected)
  const result=spawnSync(spec.exe,[],{cwd:spec.cwd,encoding:'utf8',windowsHide:true,maxBuffer:32*1024*1024,
    input:(mode==='classic'?(learned?'1\n':'0\n'):'')+events.map(e=>e.join(' ')).join('\n')+'\n'})
  assert.equal(result.status,0,result.error?.message??result.stderr)
  const rows=result.stdout.trim().split(/\r?\n/).map(line=>line.trim().split(/\s+/).map(Number))
    .filter(row=>row.length===spec.width && row.every(Number.isFinite))
  assert.equal(rows.length,events.length,'Native exe produced an incomplete trace')
  let sinceSwitch=0
  return rows.map((state,i)=>{
    sinceSwitch=i && state[5]===rows[i-1][5]+1?sinceSwitch+1:0
    const scale=spec.units
    return {state,ref:{frame:state[5],selection:state[6],sinceSwitch,yaw:state[2],
      avatarYaw:-state[2]*180/Math.PI+(mode==='classic'?180:0),
      x:state[0]*scale*(mode==='simple'?-1:1),z:state[1]*scale*(mode==='classic'?-1:1),
      toes:spec.toes.map(j=>state[8+3*j])}}
  })
}
export function nominalInput(mode,s){
  const warmup=Math.round(s.settle*60)
  const events=[]
  let edge=-1
  for(let tick=-warmup;tick<Math.round(s.duration*60);tick++){
    while(edge+1<s.events.length && s.events[edge+1].t<=tick/60+1e-7)edge++
    const e=s.events[edge]??{},x=e.right??0,z=e.fwd??0,len=Math.hypot(x,z)||1
    const camera=(mode==='simple'?Math.PI:0)-cameraYawAt(s,tick/60)*Math.PI/180
    events.push([x/len,z/len,Number(Boolean(mode==='simple'?e.sprint:e.walk)),Number(mode==='simple'&&Boolean(e.walk)),camera])
  }
  return {events,warmup}
}
async function build(mode){
  const spec=await artifacts(mode)
  await archiveRuntime(spec)
  const create=(await import(pathToFileURL(spec.module).href)).default
  const core=await create()
  if(mode==='classic'){core.FS.mkdir('/resources');core._set_learned(0)}
  for(const name of spec.dataFiles)core.FS.writeFile('/'+name,await readFile(join(spec.cwd,name)),{canOwn:true})
  assert.equal(core._initialize(),1)
  const dest=join(local,'cpp-native',mode)
  await mkdir(dest,{recursive:true})
  const fixtures=join(local,'carousel-fixtures')
  const report=[]
  const suite=await Promise.all((await readdir(fixtures)).filter(f=>f.endsWith('.json'))
    .map(async file=>JSON.parse(await readFile(join(fixtures,file),'utf8'))))
  for(const scenario of [...suite,...lateralReversals,cameraCircle]){
    const {events,warmup}=nominalInput(mode,scenario)
    const native=await nativeReplay(mode,events)
    core._reset(0)
    const state=core.HEAPF32.subarray(core._state()/4,core._state()/4+spec.width)
    let rootMax=0,jointMax=0,yawMax=0,framesMatched=0
    for(const [i,inputs] of events.entries()){
      core._step(...inputs)
      const row=native[i].state
      if(row[5]===state[5] && row[6]===state[6])framesMatched++
      rootMax=Math.max(rootMax,Math.hypot(row[0]-state[0],row[1]-state[1])*spec.units)
      yawMax=Math.max(yawMax,Math.abs(Math.atan2(Math.sin(row[2]-state[2]),Math.cos(row[2]-state[2]))))
      for(let j=7;j<spec.width;j++)jointMax=Math.max(jointMax,Math.abs(row[j]-state[j])*spec.units)
    }
    const summary={scenario:scenario.id,ticks:events.length,framesMatched,rootMax,jointAxisMax:jointMax,yawMax}
    report.push(summary)
    await writeFile(join(dest,scenario.id+'.json'),JSON.stringify({mode,scenario:scenario.id,hashes:spec.hashes,warmup,
      armed:native[warmup-1].ref,frames:native.slice(warmup).map(r=>r.ref),synthetic:summary}))
    console.log(JSON.stringify(summary))
  }
  await writeFile(join(dest,'summary.json'),JSON.stringify(report,null,2))
  assert(report.length && report.every(r=>r.framesMatched===r.ticks),'Different native and WASM selections in '+mode)
  assert(report.every(r=>r.rootMax<(mode==='simple'?.0005:.015) && r.jointAxisMax<(mode==='simple'?.0005:.02)),'Root or bones diverged in '+mode)
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  for(const mode of process.argv.slice(2).length?process.argv.slice(2):Object.keys(modes))await build(mode)
}
