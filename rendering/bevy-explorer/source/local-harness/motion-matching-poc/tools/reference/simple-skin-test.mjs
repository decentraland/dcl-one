import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const build=resolve(import.meta.dirname,'../../.local/simple-port-build')
const db=await readFile(resolve(build,'simple.db'))
const glb=await readFile(resolve(build,'Simple.glb'))
const endJson=20+glb.readUInt32LE(12)
const gltf=JSON.parse(glb.toString('utf8',20,endJson))
const positions=accessor=>{
  const view=gltf.bufferViews[gltf.accessors[accessor].bufferView]
  return new Float32Array(glb.buffer,glb.byteOffset+endJson+8+view.byteOffset,view.byteLength/4)
}
const meshByParent=new Map(gltf.nodes.map(node=>[Number(node.name.split('_')[1]),gltf.meshes[node.mesh]]))
const bones=[]
const sibling=new Map()
for(let j=1;j<db.readInt32LE(8);j++) {
  const p=356+j*28,parent=db.readInt32LE(p)
  const offset=[0,1,2].map(i=>db.readDoubleLE(p+4+8*i)*.01)
  if(Math.hypot(...offset)<1e-8) continue
  const [faces,lines]=meshByParent.get(parent).primitives
  assert.equal(faces.mode,4)
  assert.equal(lines.mode,1)
  const index=sibling.get(parent)??0
  sibling.set(parent,index+1)
  const points=positions(faces.attributes.POSITION).subarray(index*72,index*72+72)
  const outline=positions(lines.attributes.POSITION).subarray(index*72,index*72+72)
  const unique=[]
  for(let i=0;i<72;i+=3) {
    const xyz=Array.from(points.subarray(i,i+3))
    if(!unique.some(v=>xyz.every((n,k)=>n===v[k]))) unique.push(xyz)
  }
  assert.equal(unique.length,6)
  for(let i=0;i<72;i+=3) assert(unique.some(v=>v.every((n,k)=>n===outline[i+k])))
  assert(Math.hypot(...offset.map((v,i)=>v-points[9+i]))<1e-7)
  const radius=Math.hypot(...offset)*.1
  for(const ring of unique.filter(v=>v!==unique[0] && v.some((n,k)=>n!==points[9+k]))) {
    assert(Math.abs(Math.hypot(...ring.map((v,i)=>v-offset[i]*.2))-radius)<1e-7)
  }
  bones.push({parent,child:j,vertices:unique,tip:Array.from(points.subarray(9,12))})
}

const core=await (await import(pathToFileURL(resolve(build,'simple-core.mjs')).href)).default()
core.FS.writeFile('/simple.db',db,{canOwn:true})
assert.equal(core._initialize(),1)
core.FS.unlink('/simple.db')
const state=core.HEAPF32.subarray(core._state()/4,core._state()/4+121)
const quats=core.HEAPF32.subarray(core._orientations()/4,core._orientations()/4+152)
function rotate([x,y,z,w],[a,b,c]) {
  const t=2*(y*c-z*b),u=2*(z*a-x*c),v=2*(x*b-y*a)
  return [a+w*t+y*v-z*u,b+w*u+z*t-x*v,c+w*v+x*u-y*t]
}
const scenarios=[[60,0,0],[90,1,0],[90,-1,0],[60,0,0],[90,1,.55],[90,-1,.55],[60,0,0],[90,1,1],[90,-1,1]]
const rows=process.argv[2]?(await readFile(process.argv[2],'utf8')).trim().split(/\r?\n/).slice(1):null
let tick=0,maxTipMm=0,maxVertexMm=0,vertexCount=0
for(const [duration,x,run] of scenarios) for(let i=0;i<duration;i++) {
  core._step(x,0,run,0,.60)
  const native=rows?.[tick]?.trim().split(/\s+/).map(Number)
  if(rows) assert.equal(native?.[2],state[5],'native selected frame '+tick)
  for(const {parent,child,vertices,tip} of bones) {
    const joint=7+3*parent,q=quats.subarray(4*parent,4*parent+4)
    const origin=[state[joint],state[joint+1],state[joint+2]]
    const v=rotate(q,tip)
    maxTipMm=Math.max(maxTipMm,Math.hypot(...v.map((r,k)=>10*(origin[k]+100*r-state[7+3*child+k]))))
    if(!native) continue
    for(const point of vertices) {
      const sdk=rotate([-q[0],-q[1],q[2],q[3]],[point[0],point[1],-point[2]])
      const world=[-sdk[0]-(origin[0]-state[0])*.01,sdk[1]+origin[1]*.01,-sdk[2]+(origin[2]-state[1])*.01]
      const expected=[0,1,2].map(axis=>{
        const b=6+12*parent+4*axis
        return point.reduce((sum,n,k)=>sum+native[b+k]*n,native[b+3]*.01)
      })
      const delta=[world[0]+expected[0]-native[3]*.01,world[1]-expected[1],world[2]-expected[2]+native[4]*.01]
      maxVertexMm=Math.max(maxVertexMm,1000*Math.hypot(...delta))
      vertexCount++
    }
  }
  tick++
}
const report={ticks:tick,octahedra:bones.length,maxTipMm,originalRenderedVertices:vertexCount,maxVertexMm}
console.log(JSON.stringify(report))
assert(maxTipMm<.1 && maxVertexMm<1)
await writeFile(resolve(build,'skin-parity.json'),JSON.stringify(report,null,2)+'\n')
