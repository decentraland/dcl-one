import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {basename,dirname,join,resolve} from 'node:path'

export async function nativeRigUnity(mode,input,header) {
  const carousel=mode==='carousel'
  const ponton=mode==='ponton'
  const folder=join(dirname(input),'unity',carousel?header.scenario:basename(input,'.jsonl'))
  const nativePath=join(folder,carousel?header.scenario+'.jsonl':'trace.json')
  const replayPath=join(folder,carousel?'input/scenario.json':'actual-input.json')
  const dt=carousel ? .02 : 1/60
  const settle=carousel?Math.round(header.extra.settle/dt):0
  const raw=await readFile(nativePath,'utf8')
  const native=carousel?raw.trim().split(/\r?\n/).map(line=>JSON.parse(line)):JSON.parse(raw).frames
  const data=resolve(import.meta.dirname,'../../.local/carousel-data')
  const names=carousel?(await readFile(join(data,'skin-trace-order.txt'),'utf8')).trim().split(/\r?\n/):[]
  const layout=carousel?JSON.parse(await readFile(join(data,'skin-layout.json'),'utf8')).bones:[]
  function expected(tick) {
    const row=native[carousel?settle+tick-1:tick]
    assert(row,'Native recording ended before worker input')
    const joints=new Map()
    if(carousel){
      for(const [index,name] of names.entries())
        joints.set(name,[...row.skinPoints.slice(index*3,index*3+3),...row.skinRotations.slice(index*4,index*4+4)])
    } else {
      assert(row.rig?.length,'Native '+mode+' did not record the displayed humanoid')
      for(let offset=0;offset<row.rig.length;offset+=8)
        joints.set(String(row.rig[offset]),row.rig.slice(offset+1,offset+8))
    }
    const root=ponton?row.simulation:row.avatar
    return {root:carousel?[row.x,row.z]:[root.x,root.z],selection:carousel?row.frame:row.pose,
      yawRad:(carousel?row.yaw:row.avatarYaw)*Math.PI/180,joints,contacts:carousel?null:[row.leftContact,row.rightContact],
      sourceClip:carousel?null:row.sourceClip}
  }
  return {dt,nativePath,replayPath,expected,
    jointName:name=>carousel?layout[Number(name.split('_')[1])]?.name:name,
    input:(controls,x,z)=>({x,z,...(carousel?{cameraYaw:controls[0]}:{walk:Boolean(controls[0])})}),
    observed:(sample,packet)=>({root:[sample.root[0],sample.root[1]*(carousel?-1:1)],yawRad:packet[7]})}
}
