import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { readVoxellData } from './voxell-data.mjs'

const root=resolve(import.meta.dirname,'../..')
const local=join(root,'.local')
const hz=60
const dt=1/hz
const json=async path=>JSON.parse(await readFile(path,'utf8'))
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex')
const options={windowsHide:true,timeout:120000,encoding:'utf8',maxBuffer:8*1024*1024}
const sdkJoint=(pose,rootX,rootZ,units=1)=>[
  units*(pose[0]-rootX),units*pose[1],units*(rootZ-pose[2]),-pose[3],-pose[4],pose[5],pose[6],
]

function workerTicks(packets,onPacket){
  let tick=0
  for(const packet of packets){
    const [,end,steps,...controls]=packet
    assert(Number.isInteger(steps)&&steps>0&&tick+steps===end,'Discontinuous native rig input')
    onPacket(tick,steps,controls)
    tick=end
  }
  return tick
}

async function replay(executable,args,folder,cwd,env) {
  const result=spawnSync(executable,args,{...options,cwd,env})
  const log=join(folder,'native.log')
  await writeFile(log,[result.stdout,result.stderr,result.error?.message].filter(Boolean).join('\n'))
  assert.equal(result.status,0,'Native rig replay failed. See '+log)
}

async function originalCpp(mode,header,packets,folder) {
  const simple=mode==='simple'
  const units=simple ? .01 : 1
  const build=join(local,'cpp-native-visual')
  const cwd=join(local,simple?'delfem-mm-upstream/Source':'holden-upstream')
  const executable=join(build,(simple?'simple':'classic')+'-rig-view.exe')
  await access(executable).catch(()=>{throw Error('Build the original C++ rig viewers with tools/reference/cpp-native-visual-build.ps1 -Rig')})
  const warmup=Math.round(header.extra.settle*hz)
  const events=Array.from({length:warmup},()=>[0,0,0,0,packets[0][7]])
  const ticks=workerTicks(packets,(_,steps,controls)=>{
    assert(controls.length>=8,'Missing C++ replay input, selection, or yaw')
    for(let i=0;i<steps;i++)events.push(controls.slice(0,5))
  })
  assert(ticks>=Math.round(header.extra.duration*hz),'Incomplete native C++ rig input')
  const replayPath=join(folder,'inputs.txt')
  await writeFile(replayPath,events.map(e=>[...e,0].join(' ')).join('\n')+'\n')
  const env={...process.env,MM_CPP_VISUAL_INPUT:replayPath,MM_CPP_VISUAL_OUTPUT:folder,MM_CPP_VISUAL_RIG:'1'}
  if(mode==='learned')env.MM_CPP_VISUAL_LEARNED='1'
  else delete env.MM_CPP_VISUAL_LEARNED
  // In the authored Holden obstacle course its capsule hits a barrier at
  // x=-0.4 m on W→S. The current Explorer sidecar runs on the empty flat track.
  // Keep the same obstacle solver while matching the inputs and empty geometry.
  const flat=!simple && process.env.MM_CPP_NATIVE_STOCK_GEOMETRY!=='1'
  if(flat)env.MM_CPP_VISUAL_FLAT='1'
  else delete env.MM_CPP_VISUAL_FLAT
  await replay(executable,simple?['--selftest',folder]:[],folder,cwd,env)
  const nativePath=join(folder,'rig.txt')
  const rows=(await readFile(nativePath,'utf8')).trim().split(/\r?\n/)
    .map(line=>line.trim().split(/\s+/).map(Number))
  const links=simple ? JSON.parse((await readFile(join(local,'simple-port-build/simple-skin-bind.ts'),'utf8'))
    .trim().replace(/^export default /,'')) :
    Array.from({length:23},(_,parent)=>({name:'Joint_'+String(parent).padStart(2,'0'),parent}))
  const boneCount=simple?38:23
  assert.equal(rows.length,events.length,'Original C++ viewer lost rig frames')
  assert(rows.every(row=>row.length===4+7*boneCount&&row.every(Number.isFinite)),'Invalid native C++ rig row')
  await writeFile(join(folder,'runtime.json'),JSON.stringify({
    executable:sha256(await readFile(executable)),environment:flat?'flat':'authored',
    learned:mode==='learned',
  }))
  return {
    dt,nativePath,replayPath,environment:flat?'flat':'authored',
    expected(tick){
      const row=rows[warmup+tick-1]
      assert(row,'Missing C++ native tick '+tick)
      const [selection,x,z,yawRad]=row
      const joints=new Map(links.map(({name,parent})=>
        [name,sdkJoint(row.slice(4+parent*7,11+parent*7),x,z,units)]))
      const sourceJoint=index=>sdkJoint(row.slice(4+index*7,11+index*7),x,z,units)
      return {root:[x*units,z*units],selection,yawRad,joints,sourceJoint}
    },
    jointName:name=>name,
    input:(controls,x,z)=>({x,z,gait:controls[0],strafe:Boolean(controls[1]),cameraYaw:controls[2]}),
    observed(sample,packet){
      return {root:[sample.root[0]*units,sample.root[1]*units],yawRad:packet[10]}
    },
    ...(mode==='learned'?{selectionKind:'learned pose, no conventional clip index'}:{}),
  }
}

async function originalVoxell(header,packets,folder) {
  const upstream=join(local,'voxell-upstream')
  const executable=join(upstream,'target/debug/rig_replay.exe')
  await access(executable).catch(()=>{throw Error('Build the Voxell rig recorder with tools/reference/voxell-parity.ps1 -BuildRig')})
  const events=[]
  const ticks=workerTicks(packets,(tick,_,[right,fwd,sprint])=>{
    const last=events.at(-1)
    if(!last || last.right!==right || last.fwd!==fwd || last.sprint!==Boolean(sprint))
      events.push({t:(tick+1)*dt,right,fwd,sprint:Boolean(sprint)})
  })
  assert(ticks>=Math.round(header.extra.duration*hz),'Incomplete native Voxell rig input')
  const scenario={id:header.scenario,fps:hz,settle:header.extra.settle-dt,duration:(ticks+1)*dt,events}
  const sceneYaw=packets[0][9]
  assert(packets.every(p=>p[9]===sceneYaw),'Voxell capture changed starting camera basis')
  const database=await readVoxellData(root)
  const databaseHash=sha256(JSON.stringify(database))
  const bankRuntime=header.extra.reference_capture?.native
  const replayPath=join(folder,'input.json'),nativePath=join(folder,'trace.json')
  await writeFile(replayPath,JSON.stringify(scenario))
  await replay(executable,[replayPath,folder,'--no-pictures','--rig'],folder,upstream,
    {...process.env,BEVY_ASSET_ROOT:upstream})
  const {frames}=await json(nativePath)
  assert.equal(frames.length,ticks+1,'Original Voxell viewer lost rig frames')
  assert(frames.every(r=>r.rig&&Object.keys(r.rig).length),'Native Voxell trace has no original rig transforms')
  await writeFile(join(folder,'runtime.json'),JSON.stringify({
    database:databaseHash,fixture:bankRuntime,executable:sha256(await readFile(executable)),
  }))
  // The two launches start with a different facing: original camera forward
  // at -150°, Explorer at PI minus the initial SDK camera yaw. Rotate the full
  // original pose and its traveled root together before reflecting SDK Z.
  const turn=Math.PI-sceneYaw+150*Math.PI/180
  const cos=Math.cos(turn),sin=Math.sin(turn)
  const rotate=(x,z)=>[cos*x+sin*z,-sin*x+cos*z]
  const halfSin=Math.sin(turn/2),halfCos=Math.cos(turn/2)
  const names=database.joints.map(j=>j.name)
  return {
    dt,nativePath,replayPath,
    expected(tick){
      const row=frames[tick]
      assert(row,'Missing Voxell native tick '+tick)
      const root=rotate(...row.root)
      const joints=new Map(names.map(name=>{
        const pose=row.rig[name]
        assert(pose,'Missing Voxell original model joint '+name)
        const [x,z]=rotate(pose[0],pose[2])
        const [,y,,qx,qy,qz,qw]=pose
        return [name,sdkJoint([x,y,z,halfCos*qx+halfSin*qz,halfCos*qy+halfSin*qw,
          halfCos*qz-halfSin*qx,halfCos*qw-halfSin*qy],...root)]
      }))
      return {root,selection:row.pose_chunk,yawRad:row.avatar_yaw*Math.PI/180+turn,
        joints,sourceClip:row.pose_chunk,phase:row.sampled_time}
    },
    jointName:name=>name,
    input:(controls,x,z)=>({x,z,sprint:Boolean(controls[0]),sceneYaw:controls[4]}),
    observed(sample,packet){
      return {root:sample.root.slice(0,2),yawRad:packet[8]}
    },
  }
}

export async function nativeRigCppVoxell(mode,input,header,packets){
  assert(['simple','classic','learned','voxell'].includes(mode),'Unsupported native rig mode')
  assert(packets.length,'Missing controller input')
  const stock=['classic','learned'].includes(mode)&&process.env.MM_CPP_NATIVE_STOCK_GEOMETRY==='1'
  const folder=resolve(dirname(input),'native-right-rig',basename(input,'.jsonl')+(stock?'-stock':''))
  await mkdir(folder,{recursive:true})
  return mode==='voxell'?originalVoxell(header,packets,folder):originalCpp(mode,header,packets,folder)
}
