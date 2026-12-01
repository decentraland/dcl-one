import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

function mul([x,y,z,w],[a,b,c,d]) {
  return [w*a+x*d+y*c-z*b,w*b-x*c+y*d+z*a,w*c+x*b-y*a+z*d,w*d-x*a-y*b-z*c]
}
function rotate([x,y,z,w],[a,b,c]) {
  const u=2*(y*c-z*b),v=2*(z*a-x*c),s=2*(x*b-y*a)
  return [a+w*u+y*s-z*v,b+w*v+z*u-x*s,c+w*s+x*v-y*u]
}
function interpolate(a,b,t,rotation) {
  if (!rotation) return a.map((v,i)=>v+(b[i]-v)*t)
  const sign=a.reduce((sum,v,i)=>sum+v*b[i],0)<0 ? -1 : 1
  const dot=Math.min(1,a.reduce((sum,v,i)=>sum+v*b[i]*sign,0))
  const angle=Math.acos(dot)
  const weight=angle<1e-6 ? t : Math.sin(t*angle)/Math.sin(angle)
  const old=angle<1e-6 ? 1-t : Math.sin((1-t)*angle)/Math.sin(angle)
  const q=a.map((v,i)=>v*old+sign*b[i]*weight)
  const length=Math.hypot(...q)
  return q.map(v=>v/length)
}

export function readPoseClip(path,names) {
  const bytes=readFileSync(path)
  const jsonSize=bytes.readUInt32LE(12)
  const doc=JSON.parse(bytes.toString('utf8',20,20+jsonSize))
  const start=28+jsonSize
  const nodes=doc.nodes
  const parents=new Map(nodes.flatMap((node,i)=>(node.children??[]).map(j=>[j,i])))
  const joints=names.map(name=>nodes.findIndex(n=>n.name===name))
  assert(joints.every(i=>i>=0), 'Missing DCL joints in '+path)
  const tracks=new Map()
  const values=(idx,n)=>{
    const a=doc.accessors[idx],v=doc.bufferViews[a.bufferView]
    assert.equal(a.componentType,5126)
    const base=start+(v.byteOffset??0)+(a.byteOffset??0),stride=v.byteStride??4*n
    return Array.from({length:a.count},(_,i)=>Array.from({length:n},(_,j)=>bytes.readFloatLE(base+i*stride+j*4)))
  }
  let duration=0
  const animation=doc.animations[0]
  for (const {sampler,target} of animation.channels) {
    const entry=animation.samplers[sampler]
    assert.equal(entry.interpolation??'LINEAR','LINEAR')
    const times=values(entry.input,1).map(([t])=>t)
    duration=Math.max(duration,times.at(-1))
    const data=values(entry.output,target.path==='rotation'?4:3)
    tracks.set(target.node+':'+target.path,{times,data})
  }
  return time=>{
    const t=time*duration
    const global=new Map()
    function at(i,kind,fallback) {
      const track=tracks.get(i+':'+kind)
      if (!track) return nodes[i][kind]??fallback
      const {times,data}=track
      if (t<=times[0]) return data[0]
      if (t>=times.at(-1)) return data.at(-1)
      let low=0,high=times.length-1
      while (high-low>1) {
        const mid=(high+low)>>1
        if (times[mid]<=t) low=mid
        else high=mid
      }
      return interpolate(data[low],data[high],(t-times[low])/(times[high]-times[low]),kind==='rotation')
    }
    function world(i) {
      if (!global.has(i)) {
        const p=at(i,'translation',[0,0,0]),q=at(i,'rotation',[0,0,0,1]),s=at(i,'scale',[1,1,1])
        const parent=parents.get(i)
        if (parent===undefined) global.set(i,{p,q,s})
        else {
          const outer=world(parent),d=rotate(outer.q,p.map((v,j)=>v*outer.s[j]))
          global.set(i,{p:d.map((v,j)=>v+outer.p[j]),q:mul(outer.q,q),s:s.map((v,j)=>v*outer.s[j])})
        }
      }
      return global.get(i)
    }
    // glTF is right-handed. The SDK right-rig samples reflect the Z axis.
    return joints.map(i=>world(i).p.map((v,j)=>j===2?-v:v))
  }
}
