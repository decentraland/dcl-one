import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, readFile, writeFile, copyFile, stat} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import {cameraYawAt} from './camera-circle.mjs'
import {groundInputs} from './ground-cases.mjs'
import {readVoxellData} from './voxell-data.mjs'
import {runSousa} from './sousa-native.mjs'
import {runItsAshnOracle} from './itsashn-parity.mjs'
import {recordOrpanRig} from './orpan-native-rig.mjs'

const root = resolve(import.meta.dirname,'../..')
const local = join(root,'.local')
const dt = 1/60
const radians = Math.PI/180
const read = async path => JSON.parse(await readFile(path,'utf8'))
const angle = value => Math.atan2(Math.sin(value),Math.cos(value))
const rotate = (x,z,yaw) => [x*Math.cos(yaw)+z*Math.sin(yaw),z*Math.cos(yaw)-x*Math.sin(yaw)]
const modes = ['voxell','sousa','orpan','itsashn']
const require = createRequire(import.meta.url)

// Quantize onto the same 60 Hz clock as the portable. A new event replaces
// the entire key state. Holding a camera keyframe does not hold stale inputs.
export function groundTimeline(scenario) {
  assert(scenario.events.every(e=>!e.jump), 'Jump input is outside flat locomotion parity')
  const settle = Math.round((scenario.settle ?? 1)*60)
  let edge = -1
  const controls = groundInputs(scenario,60,0).map(({t, right, fwd:forward, yaw:cameraYaw, walk, sprint})=>{
    while(scenario.events[edge+1]?.t<=t+1e-9)edge++
    const turn=scenario.events[edge]?.turn??0
    assert([-1,0,1].includes(turn),'Invalid turn input')
    const yaw=cameraYaw*radians
    const divisor=Math.max(1,Math.hypot(right,forward))
    const [x,z]=rotate(right/divisor,forward/divisor,yaw)
    return {right,forward,yaw,x,z,walk,sprint,turn}
  })
  return {settle, initialYaw:cameraYawAt(scenario,0)*radians, controls}
}

async function portModule(mode) {
  const file = join(root,'references',mode+'.ts')
  const output = await build({entryPoints:[file],bundle:true,format:'esm',platform:'node',write:false,
    plugins:[{name:'reference-imports',setup(plugin){
      plugin.onResolve({filter:/^\.\/orpan-core\.mjs$/},()=>({path:join(local,'orpan-port/orpan-core.mjs')}))
      // Node can resolve package exports through the installed Windows
      // junction. Give esbuild those exact SDK files to bundle normally.
      plugin.onResolve({filter:/^@dcl\/(?:sdk\/math|ecs-math(?:\/.*)?)$/},args=>({path:require.resolve(args.path)}))
    }}]})
  return import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
}

function project(state, sx, sz, heading) {
  return [sx*state[0],sz*state[1],angle(state[2]+heading),sx*state[3],sz*state[4]]
}

async function createSynthetic(mode) {
  const module = await portModule(mode)
  if(mode==='voxell')return module.voxellPlayer(await readVoxellData(root))
  if(mode==='orpan')return module.orpanPlayer(await read(join(local,'orpan-port/meta.json')),
    await readFile(join(local,'orpan-port/database.bin')))
  if(mode==='itsashn')return module.itsAshnPlayer(await read(join(local,'night-itsashn/data/itsashn.json')),
    await readFile(join(local,'night-itsashn/data/itsashn.bin')))
  const dir = process.env.MM_SOUSA_BANK ?? join(local,'sousa-port-data')
  const typed = async (file,Type) => {
    const bytes=await readFile(join(dir,file))
    return new Type(bytes.buffer,bytes.byteOffset,bytes.byteLength/4)
  }
  return module.sousaPlayer(await read(join(dir,'samples.json')),
    await typed('features.bin',Float32Array), await typed('clips.bin',Int32Array),
    await typed('times.bin',Float32Array), await typed('tree.bin',Int32Array), await readFile(join(dir,'samples.bin')))
}

async function originalVoxell(timeline, folder) {
  const exe = join(local,'voxell-upstream/target/debug/parity_replay.exe')
  const input = join(folder,'voxell-input.json')
  const scenario = {id:'ground-parity',fps:60,settle:(timeline.settle-1)*dt,
    duration:(timeline.controls.length+1)*dt,events:timeline.controls.map((row,i)=>{
      const [right,fwd]=rotate(row.x,row.z,-timeline.initialYaw)
      return {t:(i+1)*dt,right,fwd,sprint:row.sprint}
    })}
  await writeFile(input,JSON.stringify(scenario))
  const assets=join(local,'voxell-upstream')
  const tracePath=join(folder,'trace.json')
  const previous=await stat(tracePath).catch(error=>{
    if(error.code!=='ENOENT')throw error
  })
  try {
    execFileSync(exe,[input,folder,'--no-pictures'],{cwd:assets,env:{...process.env,BEVY_ASSET_ROOT:assets},
      timeout:Math.max(60000,Math.ceil(3000*scenario.duration)),windowsHide:true,stdio:'ignore'})
  } catch(error) {
    if(error.code!=='ETIMEDOUT')throw error
    // The renderer can stall at shutdown after writing its full trace.
    const current=await stat(tracePath).catch(()=>undefined)
    if(!current || current.mtimeMs===previous?.mtimeMs)throw error
  }
  const trace=await read(tracePath)
  assert.equal(trace.scenario,scenario.id)
  const rows=trace.frames
  assert(rows.length>=timeline.controls.length+1 && rows.length<=timeline.controls.length+2)
  // The native runner uses an inclusive f32 time bound, so a terminal
  // no-input tick can be present past the tested interval.
  const yaw=Math.PI-timeline.initialYaw+150*radians
  return rows.slice(0,timeline.controls.length+1).map(row=>{
    const [x,z]=rotate(...row.root,yaw)
    return [x,-z,angle(row.avatar_yaw*radians+yaw+Math.PI)]
  })
}

async function originalSousa(timeline, folder) {
  const input = join(folder,'sousa-input.json'),trace = join(folder,'sousa-native.jsonl')
  const events = timeline.controls.map((row,i)=>({t:i*dt,right:row.x,fwd:row.z}))
  await writeFile(input,JSON.stringify({format:1,fps:60,camera_yaw:0,movement_only:true,
    settle:timeline.settle*dt,duration:events.length*dt,events}))
  const project = join(local,'sousa-reference/godot-motion-matching-demo-master')
  runSousa(['--headless','--fixed-fps','60','--log-file',join(folder,'sousa-native.log'),'--path',project,'--script',
    join(import.meta.dirname,'sousa-turn-baseline.gd'),'--',input,trace,'flat'],trace,{timeout:180000})
  const rows=(await readFile(trace,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(rows.length,events.length+1)
  assert(rows.every(row=>Math.abs(row.position[1]-rows[0].position[1])<.075),
    'Sousa left the flat floor, so the trace is not a flat-ground oracle')
  return rows.map(({position,visual_yaw,velocity})=>[-position[0],position[2],visual_yaw,
    undefined,undefined,-velocity[0],velocity[2]])
}

async function originalItsAshn(timeline, folder) {
  const work=join(local,'night-itsashn'), project=join(work,'native')
  const frames=Array.from({length:timeline.settle},()=>[0,0,false,false])
    .concat(timeline.controls.map(({x,z,walk,sprint})=>[x,z,walk,sprint]))
  // The stock body and controller run unchanged. Only the peripheral input
  // seam is replaced with the recorded world stick used by the SDK.
  await copyFile(join(import.meta.dirname,'itsashn-oracle.gd'),join(project,'itsashn-oracle.gd'))
  const trace=await runItsAshnOracle({godot:join(work,'godot/Godot_v4.7.2-stable_win64_console.exe'),
    project,output:folder,name:'itsashn',timeout:Math.max(40_000,frames.length*20),
    input:{flat:true,movementOnly:true,initialYaw:timeline.initialYaw,frames}})
  const rows=trace.slice(timeline.settle-1)
  assert(rows.every(row=>Math.abs(row.y-rows[0].y)<.075),
    'ItsAshn left the flat floor, so the trace is not a flat-ground oracle')
  return rows.map(({root})=>root.slice(0,5))
}

async function originalOrpan(timeline, folder) {
  const checkout=process.env.MM_GROUND_ORPAN_BROWSER
  if(checkout) {
    const packets=timeline.controls.map(({x,z,sprint,turn},i)=>[0,i+1,1,x,-z,sprint,0,0,0,0,0,0,turn])
    const {initial,rows}=await recordOrpanRig(folder,checkout,packets,timeline.settle*dt)
    return [initial,...rows].map(({root:[x,z],yawRad})=>[x,-z,angle(yawRad+Math.PI)])
  }
  // This module is generated from the pinned original WebGL example, not
  // from references/orpan.ts. It retains the author's database and sim().
  const {native}=await import(pathToFileURL(join(local,'orpan-port/native.mjs')).href)
  const source=native(),{R,S}=source
  for(let i=0;i<timeline.settle;i++)source.sim(dt)
  const sample=()=>[R.disp[0],-R.disp[2],angle(S.th[R.cf]+R.yaw+Math.PI)]
  const rows=[sample()]
  for(const row of timeline.controls){
    source.setInput(row.x,-row.z,row.sprint,row.turn)
    source.sim(dt)
    rows.push(sample())
  }
  return rows
}

const sources={voxell:originalVoxell,sousa:originalSousa,orpan:originalOrpan,itsashn:originalItsAshn}
function runSynthetic(mode,player,timeline,onStep) {
  const heading=timeline.initialYaw
  const steps={
    voxell:{start:Math.PI-heading,sx:1,sz:-1,rotate:Math.PI,
      input:({x,z,sprint})=>[x,-z,sprint]},
    // In stock Godot only the desired velocity rotates with the camera.
    sousa:{start:0,sx:-1,sz:1,rotate:0,input:({x,z})=>[-x,z]},
    orpan:{start:0,sx:1,sz:-1,rotate:Math.PI,input:({x,z,sprint,turn})=>[x,-z,sprint,turn]},
    itsashn:{start:heading,sx:1,sz:1,rotate:0,input:({x,z,walk,sprint})=>[x,z,walk,sprint]},
  }
  const config=steps[mode]
  player.reset(config.start)
  for(let i=0;i<timeline.settle;i++)player.step(...config.input({x:0,z:0,sprint:false,walk:false,turn:0}))
  const sample=()=>{
    const pose=project(player.state,config.sx,config.sz,config.rotate)
    if(mode==='sousa'){
      const [vx,vz]=player.controllerVelocity
      pose.push(config.sx*vx,config.sz*vz)
    }
    return pose
  }
  const rows=[sample()]
  onStep?.(0,player)
  for(const [i,row] of timeline.controls.entries()){
    player.step(...config.input(row))
    rows.push(sample())
    onStep?.(i+1,player)
  }
  return rows
}

function relative(rows,{deriveVelocity=false}={}) {
  const [originX,originZ]=rows[0]
  return rows.map(([x,z,yaw,vx,vz,controllerVx,controllerVz],tick)=>{
    const prior=rows[Math.max(0,tick-1)]
    const velocity=deriveVelocity || vx===undefined ? [(x-prior[0])/dt,(z-prior[1])/dt] : [vx,vz]
    const result={tick,t:tick*dt,x:x-originX,z:z-originZ,vx:velocity[0],vz:velocity[1],yaw:yaw/radians,
      ...(controllerVx===undefined?{}:{controllerVx,controllerVz})}
    assert(Object.values(result).every(Number.isFinite),'Nonfinite movement at tick '+tick)
    return result
  })
}

export async function groundGodotBrowser(mode, output, cases) {
  const player=await createSynthetic(mode)
  for(const scenario of cases){
    assert(/^[\w.-]+$/.test(scenario.id),'Unsafe scenario filename')
    const folder=join(output,scenario.id)
    await mkdir(folder,{recursive:true})
    const timeline=groundTimeline(scenario)
    assert(timeline.settle>=1 && timeline.controls.length,'Scenario needs settled grounded input')
    const native=relative(await sources[mode](timeline,folder),{deriveVelocity:mode!=='itsashn'})
    const debug = mode==='sousa' && process.env.MM_GROUND_SOUSA_DEBUG==='1' ? [] : null
    const synthetic=relative(runSynthetic(mode,player,timeline,debug && ((tick,port)=>{
      const {state,clips,clipTime}=port
      if(state[6]!==debug.at(-1)?.count)debug.push({tick,count:state[6],clip:clips[state[5]].name,clipTime})
    })),{deriveVelocity:mode!=='itsashn'})
    assert.equal(native.length,synthetic.length)
    const row={mode,scenario:scenario.id,native,synthetic}
    const worst=synthetic.reduce((max,pose,i)=>Math.max(max,Math.hypot(pose.x-native[i].x,pose.z-native[i].z)),0)
    await writeFile(join(output,scenario.id+'.json'),JSON.stringify(row))
    if(debug)await writeFile(join(folder,'sousa-synthetic-selections.json'),JSON.stringify(debug))
    console.log(JSON.stringify({mode,scenario:scenario.id,ticks:native.length,worstPositionM:worst}))
  }
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [mode,out,...paths]=process.argv.slice(2)
  assert(modes.includes(mode) && out && paths.length,'Usage: ground-native-godot-browser.mjs MODE OUT CASE...')
  await groundGodotBrowser(mode,resolve(out),await Promise.all(paths.map(read)))
}
