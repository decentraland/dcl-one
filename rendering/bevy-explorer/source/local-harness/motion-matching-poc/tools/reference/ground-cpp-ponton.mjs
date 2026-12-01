import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { artifacts, nativeReplay } from './cpp-oracle.mjs'
import { groundInputs as scenarioInputs } from './ground-cases.mjs'

const local = resolve(import.meta.dirname, '../../.local')
const modes = ['simple','classic','learned','ponton']
const hz = 60
const rad = Math.PI / 180
const wrap = degrees => Math.atan2(Math.sin(degrees*rad),Math.cos(degrees*rad))/rad
const readJson = async file => JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''))
const execute = promisify(execFile)
const nativeTimeout = inputs => Math.max(120000,Math.ceil(inputs.rows.length/hz*2000+30000))
const limits = {rootMax:.005,velocityMax:.05,yawMax:.5}

export function groundInputs(mode, scenario) {
  const warmup = Math.max(1,Math.round(scenario.settle*hz))
  const count = Math.round(scenario.duration*hz)
  assert(count > 0 && Number.isFinite(warmup) && scenario.events?.length)
  const rows = scenarioInputs(scenario,hz,warmup/hz).map(({t,right:rawX,fwd:rawZ,walk,sprint,yaw:cameraYaw})=>{
    const length=Math.max(1,Math.hypot(rawX,rawZ))
    const x=rawX/length, z=rawZ/length
    const angle=cameraYaw*rad
    const right=x*Math.cos(angle)+z*Math.sin(angle)
    const fwd=z*Math.cos(angle)-x*Math.sin(angle)
    const args=mode==='ponton'
      ? [right,fwd]
      : [x,z,Number(mode==='simple'?sprint:walk),Number(mode==='simple'&&walk),(mode==='simple'?Math.PI:0)-angle]
    return {t,args,input:{right:rawX,fwd:rawZ,walk,sprint,cameraYaw}}
  })
  return {rows,warmup,count}
}

function samples(rows, inputs) {
  const origin=rows[0]
  return rows.map(([x,z,yaw],tick)=>{
    const previous=rows[tick-1]??origin
    return {tick,t:tick/hz,x:x-origin[0],z:z-origin[1],vx:(x-previous[0])*hz,vz:(z-previous[1])*hz,
      yaw:wrap(yaw),input:inputs[Math.max(0,tick-1)].input}
  })
}

function cppPose(mode, x, z, yaw) {
  return mode==='simple' ? [-x*.01,z*.01,-yaw/rad] : [x,-z,180-yaw/rad]
}

async function cppOriginal(mode, folder, inputs) {
  const simple=mode==='simple'
  const exe=join(local,'cpp-native-visual',simple?'simple-rig-view.exe':'classic-rig-view.exe')
  const cwd=join(local,simple?'delfem-mm-upstream/Source':'holden-upstream')
  const tape=join(folder,'inputs.txt')
  await writeFile(tape,inputs.rows.map(row=>[...row.args,0].join(' ')).join('\n')+'\n')
  const env={...process.env,MM_CPP_VISUAL_INPUT:tape,MM_CPP_VISUAL_OUTPUT:folder,
    MM_CPP_VISUAL_RIG:'1',MM_CPP_VISUAL_MOTION_ONLY:'1'}
  delete env.MM_CPP_VISUAL_LEARNED
  if (mode==='learned') env.MM_CPP_VISUAL_LEARNED='1'
  if (!simple) env.MM_CPP_VISUAL_FLAT='1'
  await execute(exe,simple?['--selftest',folder]:[],
    {cwd,env,windowsHide:true,timeout:nativeTimeout(inputs),maxBuffer:4*1024*1024})
  const text=await readFile(join(folder,'rig.txt'),'utf8')
  const pose=text.trim().split(/\r?\n/).map(line=>{
    const [,x,z,yaw]=line.split(' ',4).map(Number)
    assert([x,z,yaw].every(Number.isFinite),'Invalid native C++ root trace')
    return cppPose(mode,x,z,yaw)
  })
  assert.equal(pose.length,inputs.rows.length,'Native C++ lost ground ticks')
  return samples(pose.slice(inputs.warmup-1),inputs.rows.slice(inputs.warmup))
}

async function cppExtracted(mode, inputs) {
  const native=await nativeReplay(mode==='learned'?'classic':mode,inputs.rows.map(row=>row.args),
    undefined,{learned:mode==='learned'})
  return samples(native.slice(inputs.warmup-1).map(({state})=>cppPose(mode,...state)),inputs.rows.slice(inputs.warmup))
}

async function cppSynthetic(mode) {
  const simple=mode==='simple'
  const directory=join(local,simple?'simple-port-build':'holden-port-build')
  const name=simple?'simple':'holden'
  const create=(await import(pathToFileURL(join(directory,name+'-core.mjs')).href)).default
  const core=await create()
  const files=simple?['simple.db']:['resources/database.bin',...(mode==='learned'
    ? ['resources/projector.bin','resources/stepper.bin','resources/decompressor.bin']:[])]
  if (!simple) {
    core.FS.mkdir('/resources')
    core._set_learned(Number(mode==='learned'))
  }
  for (const file of files)
    core.FS.writeFile('/'+file,await readFile(join(simple?directory:join(local,'holden-upstream'),file)),{canOwn:true})
  assert.equal(core._initialize(),1)
  for (const file of files) core.FS.unlink('/'+file)
  return inputs=>{
    core._reset(0)
    const state=core.HEAPF32.subarray(core._state()/4,core._state()/4+5)
    const poses=inputs.rows.map(row=>{
      core._step(...row.args)
      return cppPose(mode,...state)
    })
    return samples(poses.slice(inputs.warmup-1),inputs.rows.slice(inputs.warmup))
  }
}

async function pontonOriginal(scenario, folder, inputs) {
  const exe=pontonExecutable()
  const tape=join(folder,'input.json')
  const actual=inputs.rows.slice(inputs.warmup)
  const events=actual.flatMap(({t,args:[right,fwd]},i)=>{
    const prev=actual[i-1]?.args
    return prev && prev[0]===right && prev[1]===fwd?[]:[{t,right,fwd}]
  })
  await writeFile(tape,JSON.stringify({id:scenario.id,fps:hz,settle:inputs.warmup/hz,
    duration:(inputs.count+1)/hz,events}))
  await execute(exe,['-batchmode','-nographics','-job-worker-count','2','-parityScenario',tape,
    '-parityOutput',folder,'-logFile',join(folder,'unity.log')],{windowsHide:true,timeout:nativeTimeout(inputs)})
  const trace=await readJson(join(folder,'trace.json'))
  assert.equal(trace.scenario,scenario.id)
  assert(trace.frames.length>=inputs.count+1,'Native Ponton lost ground ticks')
  const frames=trace.frames.slice(0,inputs.count+1)
  for (const [i,row] of frames.entries())
    assert(Math.abs(row.t-i/hz)<.001,'Native Ponton clock drift at tick '+i)
  return samples(frames.map(row=>[row.simulation.x,row.simulation.z,row.simulationYaw]),actual)
}

function pontonExecutable() {
  return process.env.MM_PONTON_PLAYER ? resolve(process.env.MM_PONTON_PLAYER) : join(local,'ponton-player/PontonReference.exe')
}

async function pontonSynthetic() {
  const source=resolve(import.meta.dirname,'../../references/ponton.ts')
  const {outputFiles:[js]}=await build({entryPoints:[source],bundle:true,write:false,format:'esm',platform:'node'})
  const module=await import('data:text/javascript;base64,'+Buffer.from(js.contents).toString('base64'))
  const files=await Promise.all(['mmpose','mmfeatures','mmskeleton'].map(ext=>readFile(join(local,'ponton-port-data','JLData.'+ext))))
  const player=module.pontonPlayer(module.pontonDatabase(...files))
  return inputs=>{
    player.reset()
    const poses=inputs.rows.map(row=>{
      player.step(...row.args)
      return [player.state[0],player.state[1],player.movementYaw/rad]
    })
    return samples(poses.slice(inputs.warmup-1),inputs.rows.slice(inputs.warmup))
  }
}

export function groundErrors(native,synthetic) {
  assert.equal(native.length,synthetic.length)
  let rootMax=0,velocityMax=0,yawMax=0,rootSquared=0,velocitySquared=0,yawSquared=0
  for (const [i,a] of native.entries()) {
    const b=synthetic[i]
    assert.equal(a.t,b.t)
    const root=Math.hypot(a.x-b.x,a.z-b.z), velocity=Math.hypot(a.vx-b.vx,a.vz-b.vz)
    const yaw=Math.abs(wrap(a.yaw-b.yaw))
    rootMax=Math.max(rootMax,root)
    velocityMax=Math.max(velocityMax,velocity)
    yawMax=Math.max(yawMax,yaw)
    rootSquared+=root**2
    velocitySquared+=velocity**2
    yawSquared+=yaw**2
  }
  return {samples:native.length,rootMax,velocityMax,yawMax,rootRms:Math.sqrt(rootSquared/native.length),
    velocityRms:Math.sqrt(velocitySquared/native.length),yawRms:Math.sqrt(yawSquared/native.length)}
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2)
  const fast=args.includes('--fast')
  const verify=args.includes('--verify')
  const [mode, output, ...paths]=args.filter(arg=>!['--fast','--verify'].includes(arg))
  assert(modes.includes(mode) && output && paths.length && (!fast || mode!=='ponton'),
    'Usage: ground-cpp-ponton.mjs MODE OUTPUT CASE.json [...] [--fast] [--verify]')
  const cases=(await Promise.all(paths.map(readJson))).flat()
  const syntheticModel=mode==='ponton'?await pontonSynthetic():await cppSynthetic(mode)
  const oracleFile=fast?(await artifacts(mode==='learned'?'classic':mode)).exe:
    mode==='ponton'?pontonExecutable():
    join(local,'cpp-native-visual',mode==='simple'?'simple-rig-view.exe':'classic-rig-view.exe')
  const oracleSha256=createHash('sha256').update(await readFile(oracleFile)).digest('hex')
  await mkdir(output,{recursive:true})
  for (const scenario of cases) {
    assert(/^[\w.-]+$/.test(scenario.id) && !['.','..'].includes(scenario.id),'Invalid case ID')
    const folder=resolve(output,'native',scenario.id)
    if (!fast) await mkdir(folder,{recursive:true})
    const inputs=groundInputs(mode,scenario)
    const native=mode==='ponton'?await pontonOriginal(scenario,folder,inputs):
      fast?await cppExtracted(mode,inputs):await cppOriginal(mode,folder,inputs)
    const synthetic=syntheticModel(inputs)
    const errors=groundErrors(native,synthetic)
    const passed=Object.entries(limits).every(([key,value])=>errors[key]<=value)
    await writeFile(resolve(output,scenario.id+'.json'),JSON.stringify({
      mode,scenario:scenario.id,basis:'SDK metres, X east, Z north, yaw towards X',environment:'flat',
      oracleKind:fast?'native-extracted-logic':'native-demo',oracleSha256,native,synthetic,errors,limits,passed,
    })+'\n')
    console.log(JSON.stringify({mode,scenario:scenario.id,passed,...errors}))
    if (verify && !passed) process.exitCode=1
  }
}
