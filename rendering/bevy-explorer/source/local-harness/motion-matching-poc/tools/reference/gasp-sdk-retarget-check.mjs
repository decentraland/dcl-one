import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {build} from 'esbuild'
import {add,inverse,length,mul,rotate,scale,sub} from '../../references/itsashn-math.ts'

const [trace,referenceScene]=process.argv.slice(2)
assert(trace?.endsWith('.jsonl')&&referenceScene,'Pass the freestyle trace and staged bind pose directory')
const sidecar=name=>trace.replace(/\.jsonl$/,'.'+name+'.json')
const json=async path=>JSON.parse(await readFile(path,'utf8'))
const bundled=await build({stdin:{resolveDir:process.cwd(),contents:`
  export {createGaspAvatarRetarget} from './references/gasp-mover/avatar-retarget.ts'
  export {joints} from ${JSON.stringify(resolve(referenceScene,'src/dcl-bind.ts'))}
  export {source,rest} from ${JSON.stringify(resolve(referenceScene,'src/gasp-bind.ts'))}
`},bundle:true,format:'esm',platform:'node',write:false})
const {createGaspAvatarRetarget,joints,source,rest}=await import('data:text/javascript;base64,'+
  Buffer.from(bundled.outputFiles[0].text).toString('base64'))
const [worker,poses,original]=await Promise.all(['worker','player-frames','right-rig'].map(name=>json(sidecar(name))))
const sourceByTick=new Map()
for(const row of original){
  const joints=sourceByTick.get(row.tick)??new Array(row.total)
  sourceByTick.set(row.tick,joints)
  for(const [index,joint] of row.joints.entries())joints[row.first+index]=joint
}
const workerByTick=new Map(worker.map(row=>[row[1],row]))
const arm=[Math.SQRT1_2,0,0,Math.SQRT1_2]
const retarget=createGaspAvatarRetarget(joints,source,rest,{rotation:{x:arm[0],y:0,z:0,w:arm[3]},
  translation:{x:0,y:0,z:0},scale:.01,hips:{x:0,y:0,z:-100}})
const boneIds=['Hips','Spine','Spine1','Spine2','Neck','Head','LeftShoulder','LeftArm','LeftForeArm','LeftHand',
  'RightShoulder','RightArm','RightForeArm','RightHand','LeftUpLeg','LeftLeg','LeftFoot','LeftToeBase',
  'RightUpLeg','RightLeg','RightFoot','RightToeBase'].map(name=>joints.findIndex(joint=>joint.name==='Avatar_'+name))
assert(boneIds.every(index=>index>=0))
const toes=[boneIds[17],boneIds[21]]
function toePositions(hips,local){
  const positions=[],rotations=[]
  const hipWorld=rotate(arm,scale([hips.x,hips.y,hips.z-100],.01))
  for(const [index,joint] of joints.entries()){
    const parent=joint.parent
    rotations.push(mul(parent<0?arm:rotations[parent],local[index]))
    positions.push(parent<0?hipWorld:add(positions[parent],rotate(rotations[parent],joint.offset)))
  }
  return toes.map(index=>positions[index])
}
const component=new Float32Array(original[0].total*7)
const magnitude=p=>Math.hypot(p.x,p.y,p.z)
const regression=poses.filter(p=>!p.montage&&magnitude(p.rawHipsOffset)>60)
assert(regression.length>=2,'Expected captured pelvis overshoot frames')
let peak=0,matched=0,toeError=0
for(const p of regression){
  const row=workerByTick.get(p.tick), right=sourceByTick.get(p.tick)
  if(!row||!right||Array.from(right).some(joint=>!joint))continue
  const meshYaw=row[9]-Math.PI/2
  const undoMesh=inverse([0,0,Math.sin(meshYaw/2),Math.cos(meshYaw/2)])
  const meshY=row[18]-.88
  for(const [index,[,x,y,z,a,b,c,d]] of right.entries()){
    const worldRotation=[(a+c)*Math.SQRT1_2,(a-c)*Math.SQRT1_2,(b+d)*Math.SQRT1_2,(d-b)*Math.SQRT1_2]
    component.set(rotate(undoMesh,[z*100,x*100,(y-meshY)*100]),index*7)
    component.set(mul(undoMesh,worldRotation),index*7+3)
  }
  const pose=retarget(component)
  const expectedLocal=[]
  for(const [bone,...rotation] of p.bones)expectedLocal[boneIds[bone-1]]=rotation.map(value=>value/32767)
  const actualLocal=[]
  for(const {bone,rotation:{x,y,z,w}} of pose.rotations)actualLocal[boneIds[bone-1]]=[x,y,z,w]
  const sourceToes=toePositions(p.rawHipsOffset,expectedLocal)
  const actualToes=toePositions(pose.hipsOffset,actualLocal)
  const drift=Math.max(...actualToes.map((toe,index)=>length(sub(toe,sourceToes[index]))))
  toeError=Math.max(toeError,drift)
  matched++
  peak=Math.max(peak,magnitude(pose.hipsOffset))
  console.log(JSON.stringify({frame:p.frame,clip:row[14],rawOffset:magnitude(pose.rawHipsOffset),
    transmittedOffset:magnitude(pose.hipsOffset),toeDriftCm:drift*100}))
}
assert.equal(matched,regression.length,'Missing right-rig samples at central avatar overshoots')
assert(peak<60,'Retargeting the recorded poses still exceeds the transport range')
assert(toeError<.01,'Limiting the hips must preserve the foot contacts within one centimetre')
