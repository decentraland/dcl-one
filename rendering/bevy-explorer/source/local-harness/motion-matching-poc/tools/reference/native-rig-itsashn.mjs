import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const local=resolve(import.meta.dirname,'../../.local/night-itsashn')
const project=join(local,'native')
const dt=1/60
const warmup=60

export async function nativeRigItsAshn(_mode, input, _header, packets) {
  const replayPath=input.replace(/\.jsonl$/,'.itsashn-godot-input.json')
  const nativePath=input.replace(/\.jsonl$/,'.itsashn-godot-poses.json')
  const initialYaw=packets[0]?.[10]
  assert(Number.isFinite(initialYaw),'Missing the ItsAshn reset heading')
  const frames=Array.from({length:warmup},()=>[0,0,false,false])
  for (const [,tick,steps,x,z,walk,sprint] of packets) {
    assert.equal(tick,frames.length-warmup+steps,'Worker input has missing ticks')
    for (let i=0;i<steps;i++) frames.push([x,z,Boolean(walk),Boolean(sprint)])
  }
  await writeFile(replayPath,JSON.stringify({flat:true,initialYaw,frames}))
  const oracle='itsashn-oracle.gd'
  await copyFile(join(import.meta.dirname,oracle),join(project,oracle))
  const godot=process.env.MM_ITSASHN_GODOT || join(local,'godot/Godot_v4.7.2-stable_win64_console.exe')
  execFileSync(godot,['--headless','--fixed-fps','60','--path', project,'-s',oracle,'--',
    'inputs='+replayPath,'out='+nativePath],{windowsHide:true,timeout:60000,stdio:'inherit'})
  const {frames: poses}=JSON.parse(await readFile(nativePath,'utf8'))
  const {joints: bones}=JSON.parse(await readFile(join(local,'data/itsashn.json'),'utf8'))
  assert.equal(poses.length,frames.length)

  function expected(tick) {
    const frame=poses[warmup+tick-1]
    assert.equal(frame.final.length,bones.length*7,'Godot skeleton size changed')
    const [x,z,yaw,,,selection]=frame.root
    const joints=new Map(bones.map(({name},i)=>{
      const [px,py,pz,qx,qy,qz,qw]=frame.final.slice(i*7,i*7+7)
      // Model-local transforms published by the SDK GltfNode entities before
      // the model's 180-degree facing conversion.
      return [name,[px-x,py,z-pz,-qx,-qy,qz,qw]]
    }))
    return {root:[x,z],yawRad:yaw,selection,sourceClip:frame.name,contacts:frame.contact,joints}
  }
  return {dt,replayPath,nativePath,expected,jointName:name=>name,
    input:([walk,sprint],x,z)=>({x,z,walk:Boolean(walk),sprint:Boolean(sprint)}),
    environment:'Original Godot flat floor and foot IK, source Quaternius rig',
    selectionKind:'Godot matched segment'}
}
