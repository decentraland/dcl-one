import assert from 'node:assert/strict'
import {existsSync,readFileSync,readdirSync} from 'node:fs'
import {basename,join} from 'node:path'
import {readPoseClip} from './pose-clip.mjs'

// The player pose is sampled from the clip and cursor reported by Bevy.
// Mixed frames are counted separately for viewport review.
const args=process.argv.slice(2)
const simpleNative=args.includes('--simple-native')
const [scene,stock,...folders]=args.filter(arg=>arg!=='--simple-native')
assert(scene && stock && folders.length,
  'Usage: compare-body.mjs <staged scene> <embedded avatar animations> <capture directory> [...] [--simple-native]')
const parse=path=>JSON.parse(readFileSync(path,'utf8'))
const declaration=(path,name)=>{
  const line=readFileSync(path,'utf8').split(/\r?\n/).find(line=>line.startsWith(name+' '))
  assert(line,'Missing '+name+' in '+path)
  return JSON.parse(line.slice(name.length+1))
}
const source=join(scene,'src')
const bind=declaration(join(source,'dcl-bind.ts'),'export const joints =')
const assets=declaration(join(source,'reference-assets.ts'),'export default')
const asset=name=>{
  const entry=assets.find(a=>a.name===name)
  assert(entry,'Missing staged '+name)
  return JSON.parse(Buffer.concat(Array.from({length:entry.chunks},(_,i)=>
    readFileSync(join(scene,'data',entry.base+'-'+i+'.bin')))))
}
const modeMaps=new Map()
function mapping(mode) {
  if(modeMaps.has(mode)) return modeMaps.get(mode)
  const base=kind=>bind.map(b=>b.source[kind])
  const values=mode==='simple'?base(0).map(i=>'SimpleBone_'+i):
    mode==='classic'||mode==='learned'?base(1).map(i=>'Joint_'+String(i).padStart(2,'0')):
    mode==='ponton'?base(2).map(String):
    mode==='voxell'?base(3).map(i=>assetOnce('voxell.json').joints[i].name):
    mode==='sousa'?bound('sousa').map(i=>'Sousa_'+assetOnce('sousa/samples.json').rig[i].name):
    mode==='orpan'?bound('orpan').map(i=>i===0?'Hips':orpanNames().get(i)):
    mode==='carousel'?base(1).map(i=>assetOnce('carousel/ch24-bind.json').find(b=>b.source===i)?.name):
    mode==='emm'?bound('emm').map(String):
    mode==='o3de'?bound('o3de').map(i=>o3deNames().get(i)):
    mode==='itsashn'?bound('itsashn').map(i=>assetOnce('itsashn/itsashn.json').joints[i].name):
    mode==='gasp'?bound('gasp').map(i=>assetOnce('gasp/motion.json').bones[i]):undefined
  assert(values,'Unknown mode '+mode)
  modeMaps.set(mode,values)
  return values
}
const metadata=new Map()
function assetOnce(name) {
  if(!metadata.has(name))metadata.set(name,asset(name))
  return metadata.get(name)
}
const bound=mode=>declaration(join(source,mode+'-bind.ts'),'export const source =')
function orpanNames() {
  return new Map(assetOnce('orpan/meta.json').mannequin.map((segment,i)=>[segment[1],'Joint '+i]))
}
function o3deNames() {
  return new Map(declaration(join(source,'o3de-skin-bind.ts'),'export default').map(b=>[b.source,b.name]))
}

const names=bind.map(b=>b.name)
const key=name=>names.indexOf('Avatar_'+name)
const hip=key('Hips'),leftArm=key('LeftArm'),rightArm=key('RightArm')
const degrees=180/Math.PI
const sub=(a,b)=>a.map((v,i)=>v-b[i])
const dot=(a,b)=>a.reduce((sum,v,i)=>sum+v*b[i],0)
const midpoint=(a,b)=>a.map((v,i)=>(v+b[i])*.5)
const wrap=angle=>Math.atan2(Math.sin(angle),Math.cos(angle))
function angle(a,b) {
  const scale=Math.hypot(...a)*Math.hypot(...b)
  if(scale<1e-8) return undefined
  return Math.acos(Math.max(-1,Math.min(1,dot(a,b)/scale)))*degrees
}
function bodyAxes(points) {
  const pairs=[[leftArm,rightArm],[key('LeftUpLeg'),key('RightUpLeg')]]
  const side=pairs.flatMap(([l,r])=>points[l] && points[r]?[sub(points[l],points[r])]:[])
    .find(([x,,z])=>Math.hypot(x,z)>.01)
  if(!side)return undefined
  const [x,,z]=side,l=Math.hypot(x,z)
  return {side:[x/l,0,z/l],forward:[z/l,0,-x/l]}
}
function local(v,axes) {
  return [dot(v,axes.side),v[1],dot(v,axes.forward)]
}

const segments=bind.flatMap(({parent,name},i)=>parent<0?[]:[[name.replace('Avatar_',''),parent,i]])
// The head, elbows, knees, and ankles also carry local bend independent of facing.
const bends=['Neck','LeftForeArm','RightForeArm','LeftLeg','RightLeg','LeftFoot','RightFoot']
  .map(name=>{
    const joint=key(name),parent=bind[joint].parent,child=bind.findIndex(b=>b.parent===joint)
    return [name,parent,joint,child]
  })
const round=n=>+n.toFixed(2)
function add(values,name,value,time) {
  if(!Number.isFinite(value))return
  if(!values.has(name))values.set(name,[])
  values.get(name).push({value,time})
}
function summary(samples) {
  const sorted=samples.toSorted((a,b)=>Math.abs(a.value)-Math.abs(b.value))
  return {n:samples.length,median:round(samples.map(x=>x.value).sort((a,b)=>a-b)[Math.floor(samples.length*.5)]),
    p95:round(Math.abs(sorted[Math.floor((sorted.length-1)*.95)].value)),peak:sorted.at(-1)}
}
const stockNames={idle_male:'idle',walk:'walk',walk_male:'walk',run:'run',run_male:'run',jump:'jump2'}
const poseClips=new Map()
function sampler(clip) {
  const stockFile=stockNames[clip.split(':').at(-1).toLowerCase()]
  const file=clip.startsWith('mm_')?join(scene,'assets/player',clip+'.glb'):
    stockFile?join(stock,stockFile+'.glb'):undefined
  if(!file || !existsSync(file))return undefined
  if(!poseClips.has(file))poseClips.set(file,readPoseClip(file,names))
  return poseClips.get(file)
}

const cases=[]
for(const folder of folders) {
  for(const file of readdirSync(folder).filter(f=>f.endsWith('.right-rig.json'))) {
    const prefix=join(folder,file.slice(0,-'.right-rig.json'.length))
    if(!existsSync(prefix+'.jsonl') || !existsSync(prefix+'.worker.json'))continue
    const [mode]=basename(prefix).split('-')
    const targets=mapping(mode)
    const [header,...rows]=readFileSync(prefix+'.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse)
    const frames=rows.filter(r=>r.type==='frame')
    const worker=parse(prefix+'.worker.json')
    const packets=new Map()
    for(const packet of parse(prefix+'.right-rig.json')) {
      const joints=packets.get(packet.tick)??new Map()
      for(const [name,...q] of packet.joints) joints.set(String(name),q.slice(0,3))
      packets.set(packet.tick,joints)
    }
    if(simpleNative && mode==='simple') {
      const {nativeRigCppVoxell}=await import('./native-rig-cpp-voxell.mjs')
      const source=await nativeRigCppVoxell(mode,prefix+'.jsonl',header,worker)
      const lastTick=worker.at(-1)[1]
      for(const [tick,rig] of packets) {
        if(tick>lastTick)continue
        const pose=source.expected(tick)
        // The octahedra omit some endpoints. Fill them from the native replay
        // only on ticks corroborated by the visible reference rig.
        if(![...rig].every(([name,point])=>pose.joints.get(name)?.slice(0,3)
          .every((v,i)=>Math.abs(v-point[i])<.002)))continue
        for(const [i,name] of targets.entries())if(!rig.has(name))rig.set(name,pose.sourceJoint(bind[i].source[0]).slice(0,3))
      }
    }
    let last=-1,sampled=0,mixed=0,unavailable=0,stockFrames=0
    const limbs=new Map(), metrics=new Map(), rightJoints=new Set()
    for(const row of frames) {
      const delivered=row.extra?.stage?.reply?.relay?.b_put
      if(delivered!==undefined)while(last+1<worker.length && worker[last+1][0]<delivered+1)last++
      const right=last>=0?packets.get(worker[last][1]):undefined
      const active=row.extra?.anim?.find(x=>x.w>=.95)
      if(!active) {mixed++;continue}
      const sample=sampler(active.clip)
      if(!right || !sample) {unavailable++;continue}
      const original=targets.map(name=>{
        const point=right.get(name)
        // ItsAshn publishes its X-mirrored native coordinates to the SDK rig.
        return point && mode==='itsashn'?[-point[0],point[1],point[2]]:point
      })
      const player=sample(active.t),pa=bodyAxes(player),oa=bodyAxes(original)
      if(!pa || !oa) {unavailable++;continue}
      sampled++
      stockFrames+=Number(!active.clip.startsWith('mm_'))
      for(const [i,p] of original.entries())if(p)rightJoints.add(i)
      for(const [name,a,b] of segments) {
        if(!original[a] || !original[b])continue
        add(limbs,name,angle(local(sub(player[b],player[a]),pa),local(sub(original[b],original[a]),oa)),row.t)
      }
      for(const [name,a,b,c] of bends) {
        if(!original[a] || !original[b] || !original[c])continue
        const value=pose=>angle(sub(pose[a],pose[b]),sub(pose[c],pose[b]))
        add(metrics,name+' bend',value(player)-value(original),row.t)
      }
      const torso=(pose,axes)=>{
        const direction=local(sub(midpoint(pose[leftArm],pose[rightArm]),pose[hip]),axes)
        return [Math.atan2(direction[2],direction[1])*degrees,Math.atan2(direction[0],direction[1])*degrees]
      }
      if(original[hip] && original[leftArm] && original[rightArm]) {
        const a=torso(player,pa),b=torso(original,oa)
        add(metrics,'torso pitch',a[0]-b[0],row.t)
        add(metrics,'torso roll',a[1]-b[1],row.t)
        const l=key('LeftUpLeg'),r=key('RightUpLeg')
        if(original[l]&&original[r]){
          // Express shoulder width in pelvis widths so overall model scale cancels.
          const shoulderRatio=pose=>Math.hypot(...sub(pose[leftArm],pose[rightArm]))/Math.hypot(...sub(pose[l],pose[r]))
          add(metrics,'shoulder/pelvis width difference (%)',100*(shoulderRatio(player)/shoulderRatio(original)-1),row.t)
          const twist=(pose,axes)=>{
            const v=local(sub(pose[l],pose[r]),axes)
            return Math.atan2(v[2],v[0])
          }
          add(metrics,'torso twist',wrap(twist(player,pa)-twist(original,oa))*degrees,row.t)
        }
      }
      for(const side of ['Left','Right']) {
        const ankle=key(side+'Foot'),toe=key(side+'ToeBase'),knee=key(side+'Leg'),thigh=key(side+'UpLeg')
        if(!original[toe] || !original[ankle] || !original[knee] || !original[thigh]) continue
        const leg=pose=>Math.hypot(...sub(pose[ankle],pose[knee]))+Math.hypot(...sub(pose[knee],pose[thigh]))
        const d=leg(player),r=leg(original)
        if(d>.1 && r>.1) add(metrics,side+' toe height (cm at DCL scale)',100*(player[toe][1]-original[toe][1]*d/r),row.t)
      }
    }
    cases.push({mode,trace:prefix,frames:frames.length,sampled,mixed,unavailable,stockFrames,
      missingJoints:names.filter((_,i)=>!rightJoints.has(i)),
      segments:Object.fromEntries([...limbs].map(([k,v])=>[k,summary(v)])),
      metrics:Object.fromEntries([...metrics].map(([k,v])=>[k,summary(v)]))})
  }
}
console.log(JSON.stringify(cases,null,2))
