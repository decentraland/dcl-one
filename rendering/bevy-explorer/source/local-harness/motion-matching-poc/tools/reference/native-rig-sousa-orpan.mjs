import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { recordOrpanRig } from './orpan-native-rig.mjs'

const local=resolve(import.meta.dirname,'../../.local')
const json=async file=>JSON.parse(await readFile(file,'utf8'))
const lines=async file=>(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const dt=1/60
const observed=sample=>({root:sample.root.slice(0,2),yawRad:sample.root[2]})
const jointName=name=>name

// Output the same handedness and parent-relative transforms as the right rig's
// node overrides, while retaining the original reference's native root axes.
function reflectZ([x,y,z,qx,qy,qz,qw],root,vertical=0) {
  return [x-root[0],y-vertical,root[1]-z,-qx,-qy,qz,qw]
}

export async function nativeRigSousaOrpan(mode, inputPath, header, packets, checkout) {
  const base=basename(inputPath,'.jsonl'),dir=dirname(inputPath)
  if(mode==='sousa') {
    const folder=resolve(dir,'godot',base)
    const nativePath=resolve(folder,'native.jsonl.rig.jsonl')
    const replayPath=resolve(folder,'input.json')
    const [rows,rigRows,bones,metadata]=await Promise.all([
      lines(resolve(folder,'native.jsonl')),lines(nativePath),
      json(resolve(local,'sousa-skin/skeleton.json')),json(resolve(local,'sousa-port-data/samples.json')),
    ])
    assert.equal(rows.length,rigRows.length,'Godot did not record every right-rig tick')
    const indices=new Map(bones.map(({name},i)=>[name,i]))
    const visible=metadata.rig.map(({name})=>{
      const index=indices.get(name)
      assert(index!==undefined,'Unmapped Sousa VRM joint '+name)
      return [name,index]
    })
    return {
      dt,nativePath,replayPath,observed,jointName,
      input:(_controls,x,z)=>({right:x,forward:z}),
      expected(tick) {
        const movement=rows[tick],rig=rigRows[tick]
        assert(rig?.tick===tick && movement?.tick===tick,'Missing Sousa pose at tick '+tick)
        const selection=metadata.clips.findIndex(c=>movement.selected_clip.endsWith('/'+c.name))
        assert(selection>=0,'Unknown Godot clip '+movement.selected_clip)
        const root=[movement.position[0],movement.position[2]]
        return {root,selection,yawRad:movement.visual_yaw,sourceClip:movement.selected_clip,
          joints:new Map(visible.map(([name,index])=>['Sousa_'+name,
            reflectZ(rig.bones.slice(index*7,index*7+7),root,movement.position[1])]))}
      },
    }
  }
  assert.equal(mode,'orpan')
  const { nativePath,replayPath,rows }=await recordOrpanRig(resolve(dir,'orpan',base),
    checkout??process.env.MM_NATIVE_RIG_CHECKOUT,packets,header.extra.settle)
  const byTick=new Map(rows.map(row=>[row.tick,row]))
  return {
    dt,nativePath,replayPath,observed,jointName,
    input:(controls,x,z)=>({right:x,forward:-z,run:Boolean(controls[0]),turn:controls[7]??0}),
    expected(tick) {
      const row=byTick.get(tick)
      assert(row,'Missing OrpanAp pose at tick '+tick)
      const {root,selection,yawRad,sourceClip}=row
      return {root,selection:Math.fround(selection),yawRad,sourceClip,
        joints:new Map(row.joints.map(([name,...values])=>[name,reflectZ(values,root)]))}
    },
  }
}
