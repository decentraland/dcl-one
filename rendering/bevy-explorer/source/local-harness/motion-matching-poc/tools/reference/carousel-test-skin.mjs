import assert from 'node:assert/strict'
import {readFileSync,readdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {build} from 'esbuild'
import {carouselAvatar} from '../../references/carousel-avatar.ts'

const root=resolve(import.meta.dirname,'../..'), folder=resolve(root,'.local/carousel-data')
const get=f=>readFileSync(resolve(folder,f)), corpus=JSON.parse(get('meta.json'))
const bind=JSON.parse(get('ch24-bind.json')), layout=JSON.parse(get('skin-layout.json'))
const order=get('skin-trace-order.txt').toString().trim().split(/\r?\n/).map(name=>layout.bones.findIndex(b=>b.name===name))
assert(order.length===20 && order.every(j=>j>=0),'Invalid Unity retarget map')
const bundle=await build({stdin:{contents:"export {carouselSkinPose} from './carousel-skin.ts'",resolveDir:resolve(root,'references')},
  write:false,bundle:true,format:'esm',plugins:[{name:'remove-sdk-renderer',setup(build){
    build.onResolve({filter:/^@dcl\/sdk\/ecs$/},()=>({path:'ecs',namespace:'mock',sideEffects:false}))
    build.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:'export const engine={},Transform={},GltfContainer={},GltfNode={},GltfContainerLoadingState={},GltfNodeState={},GltfNodeStateValue={},VisibilityComponent={};'}))
  }}]})
const {carouselSkinPose}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const skin=carouselSkinPose(bind),features=get('features.bin')
const player=carouselAvatar(corpus,new Float32Array(features.buffer,features.byteOffset,features.length/4),get('poses.bin'))
let ticks=0,maxPosition=0,maxAngle=0,footPosition=0,footAngle=0,adapterFoot=0,worst=[]
for(const f of readdirSync(resolve(root,'.local/carousel-fixtures'))){
  const scenario=JSON.parse(readFileSync(resolve(root,'.local/carousel-fixtures',f)))
  const trace=readFileSync(resolve(root,'.local/carousel-traces',scenario.id+'.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse)
  let event=-1
  player.reset(0)
  for(const row of trace){
    const t=row.tick*corpus.fixedDt-scenario.settle
    while(event+1<scenario.events.length && scenario.events[event+1].t<=t+.00001)event++
    const key=scenario.events[event]??{}
    player.step(key.right??0,key.fwd??0,scenario.camera_yaw*Math.PI/180)
    skin.update(player.nativeOrientations)
    for(let j=0;j<order.length;j++){
      const i=order[j],p=skin.positions[i],q=skin.rotations[i],n=row.skinRotations.slice(4*j,4*j+4)
      const err=Math.hypot(p.x-row.skinPoints[3*j],p.y-row.skinPoints[3*j+1],p.z-row.skinPoints[3*j+2])
      const dot=Math.abs(n[0]*q.x+n[1]*q.y+n[2]*q.z+n[3]*q.w)/(Math.hypot(...n)*Math.hypot(q.x,q.y,q.z,q.w))
      const angle=2*Math.acos(Math.min(1,dot))*180/Math.PI
      if(angle>maxAngle)worst=[scenario.id,row.tick,layout.bones[i].name,angle]
      maxPosition=Math.max(maxPosition,err);maxAngle=Math.max(maxAngle,angle)
      if(layout.bones[i].name.endsWith('Foot')){footPosition=Math.max(footPosition,err);footAngle=Math.max(footAngle,angle)}
    }
    for(const j of [4,8]){
      const p=7+3*j
      adapterFoot=Math.max(adapterFoot,Math.hypot(
        player.state[p]-player.state[0]-(row.points[3*j]-row.x),player.state[p+1]-row.points[3*j+1],
        player.state[1]-player.state[p+2]-(row.points[3*j+2]-row.z)))
    }
    ticks++
  }
}
console.log(JSON.stringify({ticks,maxPosition,maxAngle,footPosition,footAngle,adapterFoot,worst}))
assert(ticks>4000 && maxPosition<.002 && maxAngle<.25 && adapterFoot<.001,'Native Ch24 retarget diverged')
