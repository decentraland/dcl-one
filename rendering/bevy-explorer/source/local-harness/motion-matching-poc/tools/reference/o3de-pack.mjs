import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'

const local=resolve(import.meta.dirname,'../../.local')
const input=resolve(local,'o3de-native'),out=resolve(local,'o3de-port-data')
const rows=file=>readFileSync(resolve(input,file),'utf8').trim().split(/\r?\n/).slice(1).map(line=>line.split(','))
const manifest=JSON.parse(readFileSync(resolve(out,'manifest.json')))
const rig=rows('rig.csv').map(([index,parent,name,...bind])=>({name:name||'__actor__',parent:+parent,bind:bind.map(Number)}))
const clips=rows('clips.csv').map(([motion,,first,count,duration])=>({name:manifest.motions[+motion].id,first:+first,count:+count,duration:+duration}))
const frames=rows('match-frames.csv').map(([row,take,time])=>({row:+row,take:+take,time:+time}))
const poseCount=clips.at(-1).first+clips.at(-1).count
const raw=readFileSync(resolve(input,'local-poses.f32'))
assert.equal(raw.length,poseCount*rig.length*40)
const data=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4)
const dims=59
const src=readFileSync(resolve(input,'match-features.f32'))
assert.equal(src.length,frames.length*dims*4)
const matrix=new Float32Array(src.buffer,src.byteOffset,src.length/4)
const features=new Float32Array(frames.length*(dims+2))
for(const {row,take,time} of frames) {
  features.set(matrix.subarray(row*dims,(row+1)*dims),row*(dims+2))
  features[row*(dims+2)+59]=take;features[row*(dims+2)+60]=time
}
mkdirSync(out,{recursive:true})
writeFileSync(resolve(out,'features.bin'),Buffer.from(features.buffer))

// Preserve the actual EMotionFX broad-phase buckets. Some internal nodes
// retain candidates for the side whose small leaf was merged into its parent.
const columns=rows('kd-columns.csv').map(r=>+r[1])
assert.deepEqual(columns,Array.from({length:15},(_,i)=>44+i))
const nodes=rows('kd-nodes.csv').map(r=>r.map(Number))
const nodeBytes=readFileSync(resolve(input,'kd-frames.u32'))
const indices=new Uint32Array(nodeBytes.buffer,nodeBytes.byteOffset,nodeBytes.length/4)
function loadNode(index){
  const [id,left,right,dimension,median,first,count]=nodes[index]
  assert.equal(index,id)
  assert(dimension>=0 && dimension<=columns.length && first+count<=indices.length)
  const children=left<0 && right<0 ? undefined : [left,right].map(i=>i<0?null:loadNode(i))
  return {median,children,rows:count?Array.from(indices.subarray(first,first+count)):undefined}
}
const tree=loadNode(0)
const strideIn=10*rig.length
const base=rig.map((_,j)=>Array.from(data.subarray(j*10,j*10+10)))
const moving=rig.map(()=>[false,false,false])
for(let f=0;f<poseCount;f++)for(let j=0;j<rig.length;j++){
  const i=f*strideIn+j*10,b=base[j],v=moving[j],sign=data[i+3]*b[3]+data[i+4]*b[4]+data[i+5]*b[5]+data[i+6]*b[6]<0?-1:1
  if(!v[0])v[0]=[0,1,2].some(k=>Math.abs(data[i+k]-b[k])>1e-6)
  if(!v[1])v[1]=[3,4,5,6].some(k=>Math.abs(data[i+k]*sign-b[k])>1e-6)
  if(!v[2])v[2]=[7,8,9].some(k=>Math.abs(data[i+k]-b[k])>1e-5)
}
let stride=0
const joints=rig.map((b,j)=>{
  const offsets=moving[j].map((dynamic,k)=>{
    if(!dynamic)return -1
    const at=stride
    stride+=k===1 ? 8:12
    return at
  })
  return {...b,base:base[j],offsets}
})
const poses=Buffer.allocUnsafe(stride*poseCount)
for(let f=0;f<poseCount;f++)for(let j=0;j<joints.length;j++){
  const source=f*strideIn+j*10, target=f*stride, [p,q,s]=joints[j].offsets
  if(p>=0)for(let k=0;k<3;k++)poses.writeFloatLE(data[source+k],target+p+4*k)
  if(q>=0)for(let k=0;k<4;k++)poses.writeInt16LE(Math.round(Math.max(-1,Math.min(1,data[source+3+k]))*32767),target+q+2*k)
  if(s>=0)for(let k=0;k<3;k++)poses.writeFloatLE(data[source+7+k],target+s+4*k)
}
// Candidate exclusion only limits search. A playing source can advance
// through these frames, so retain their native query features separately.
const present=new Uint8Array(poseCount)
for(const {take,time} of frames)present[clips[take].first+Math.round(time*30)]=1
const gaps=rows('pose-gap-features.csv')
const gapFrames=[],gapBytes=Buffer.allocUnsafe(gaps.length*15*4)
for(const [i,values] of gaps.entries()){
  const dense=Number(values[0])
  assert(Number.isInteger(dense) && dense>=0 && dense<poseCount && !present[dense],'Invalid gap frame '+dense)
  assert.equal(values.length,16)
  gapFrames.push(dense)
  present[dense]=1
  for(let k=0;k<15;k++){
    const value=Number(values[k+1])
    assert(Number.isFinite(value))
    gapBytes.writeFloatLE(value,(i*15+k)*4)
  }
}
assert(!present.includes(0),'Missing native query features for an excluded frame')
const meta={format:1,joints,clips,stride,tree,gapFrames,costs:manifest.features.slice(1).map(f=>f.costFactor),
  graph:manifest.graphSettings,trajectory:manifest.features[0]}
writeFileSync(resolve(out,'poses.bin'),Buffer.concat([poses,gapBytes]))
writeFileSync(resolve(out,'meta.json'),JSON.stringify(meta))
console.log({rows:frames.length,poseCount,joints:joints.length,stride,poseBytes:poses.byteLength,
  featureBytes:features.byteLength,gapFrames:gapFrames.length,gapBytes:gapBytes.length})
