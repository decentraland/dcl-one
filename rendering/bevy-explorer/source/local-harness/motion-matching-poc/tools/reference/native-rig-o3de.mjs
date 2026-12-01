import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const local=resolve(import.meta.dirname,'../../.local')

async function readCSV(path) {
  const [header,...lines]=(await readFile(path,'utf8')).trim().split(/\r?\n/)
  const fields=header.split(',')
  return lines.map(line=>Object.fromEntries(line.split(',').map((value,i)=>[fields[i],Number(value)])))
}

function mul([ax,ay,az,aw],[bx,by,bz,bw]) {
  return [aw*bx+ax*bw+ay*bz-az*by,aw*by-ax*bz+ay*bw+az*bx,
    aw*bz+ax*by-ay*bx+az*bw,aw*bw-ax*bx-ay*by-az*bz]
}

function rotate([x,y,z,w],[px,py,pz]) {
  const tx=2*(y*pz-z*py),ty=2*(z*px-x*pz),tz=2*(x*py-y*px)
  return [px+w*tx+y*tz-z*ty,py+w*ty+z*tx-x*tz,pz+w*tz+x*ty-y*tx]
}

export async function nativeRigO3de(mode,input,header,packets) {
  assert.equal(mode,'o3de')
  const id=header.scenario
  const folder=join(dirname(input),'game-launcher',id)
  const motionPath=join(folder,id+'.csv')
  const nativePath=motionPath+'.rig.csv'
  const replayPath=join(folder,'actual-input.json')
  const [native,motion,bindText,meta]=await Promise.all([
    readCSV(nativePath),readCSV(motionPath),readFile(join(local,'o3de-port-data/o3de-skin-bind.ts'),'utf8'),
    readFile(join(local,'o3de-port-data/meta.json'),'utf8').then(JSON.parse),
  ])
  const links=JSON.parse(bindText.trim().replace(/^export default /,''))
  assert(links.length>0,'No SDK bindings for the original Rin model')
  const bySource=new Map(links.map(link=>{
    assert.equal(meta.joints[link.source]?.name,link.bone,'Rin bind points at a different native bone')
    return [link.source,link]
  }))
  assert.equal(bySource.size,links.length,'Rin bindings must name one transform per source joint')
  const byTick=new Map()
  for(const row of native) {
    const bone=bySource.get(row.joint)
    if(!bone) continue
    let joints=byTick.get(row.tick)
    if(!joints) byTick.set(row.tick,joints=new Map())
    assert(!joints.has(bone.name),'Duplicate native Rin joint '+bone.name)
    // EMotionFX is Z-up, and SDK space mirrors the glTF Z axis. Remove planar root
    // translation at the probe, then express the original FBX bind basis in SDK.
    const q=[-row.qx,-row.qz,-row.qy,row.qw]
    assert([row.x,row.y,row.z,...q].every(Number.isFinite) && Math.hypot(...q)>.99,
      'Invalid native Rin transform for '+bone.name+' at tick '+row.tick)
    const [dx,dy,dz]=rotate(q,bone.delta)
    joints.set(bone.name,[row.x+dx,row.z+dy,row.y+dz,...mul(q,bone.align)])
  }
  const motionByTick=new Map(motion.map(row=>[row.tick,row]))
  const expected=tick=>{
    const row=motionByTick.get(tick-1)
    const joints=byTick.get(tick-1)
    assert(joints?.size===links.length && row,'Incomplete native Rin frame '+(tick-1))
    return {root:[row.rootX,row.rootY],selection:row.selectedFrame>1e12?-1:row.selectedFrame,
      yawRad:Math.atan2(row.rootFacingX,row.rootFacingY),joints,sourceClip:row.clip}
  }
  for(const [,tick] of packets) expected(tick)
  return {dt:1/60,nativePath,replayPath,expected,jointName:name=>name,
    input:(_controls,x,z)=>({x,z}),
    observed:(sample,packet)=>({root:sample.root.slice(0,2),selection:packet[5],yawRad:packet[11]})}
}
