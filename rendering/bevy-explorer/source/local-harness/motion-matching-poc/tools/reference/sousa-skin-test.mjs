import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const root=resolve(import.meta.dirname,'../..'), skinDir=resolve(root,'.local/sousa-skin')
const data=path=>readFile(resolve(root,'.local/sousa-port-data',path))
const typed=async(path,T)=>{ const b=await data(path); return new T(b.buffer,b.byteOffset,b.length/T.BYTES_PER_ELEMENT) }
const packed=await build({entryPoints:[resolve(root,'references/sousa.ts')],write:false,bundle:true,format:'esm',platform:'node'})
const {sousaPlayer}=await import('data:text/javascript;base64,'+Buffer.from(packed.outputFiles[0].contents).toString('base64'))
const meta=JSON.parse(await data('samples.json'))
const player=sousaPlayer(meta,await typed('features.bin',Float32Array),await typed('clips.bin',Int32Array),
  await typed('times.bin',Float32Array),await typed('tree.bin',Int32Array),await data('samples.bin'))
const trace=process.argv[2]??resolve(skinDir,'native.jsonl')
const lines=async path=>(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const native=await lines(trace), full=await lines(trace+'.rig.jsonl')
const rest=JSON.parse(await readFile(resolve(skinDir,'skeleton.json')))
const source=await readFile(resolve(skinDir,'Sousa.glb'))
const metadataLength=source.readUInt32LE(12), gltf=JSON.parse(source.subarray(20,20+metadataLength))
const payload=source.subarray(28+metadataLength)
const lanes={SCALAR:1,VEC3:3,VEC4:4,MAT4:16}
function values(i,row) {
  const a=gltf.accessors[i], v=gltf.bufferViews[a.bufferView], count=lanes[a.type]
  const size=({5121:1,5123:2,5125:4,5126:4})[a.componentType]
  const base=(v.byteOffset??0)+(a.byteOffset??0)+row*(v.byteStride??count*size)
  return Array.from({length:count},(_,j)=>a.componentType===5126?payload.readFloatLE(base+j*4):payload.readUIntLE(base+j*size,size))
}
const add=(a,b)=>a.map((v,j)=>v+b[j])
const mul=([x,y,z,w],[a,b,c,d])=>[w*a+x*d+y*c-z*b,w*b-x*c+y*d+z*a,w*c+x*b-y*a+z*d,w*d-x*a-y*b-z*c]
const rotate=(q,v)=>mul(mul(q,[...v,0]),[-q[0],-q[1],-q[2],q[3]]).slice(0,3)
const restByName=new Map(rest.map((b,i)=>[b.name,i]))
const links=new Map(meta.rig.map((b,i)=>['Sousa_'+b.name,i]))
const selected=[],shoes=[[],[]]
for(const n of gltf.nodes.filter(n=>n.mesh!==undefined)) {
  const skin=gltf.skins[n.skin]
  for(const primitive of gltf.meshes[n.mesh].primitives) {
    const {POSITION,JOINTS_0,WEIGHTS_0}=primitive.attributes
    const count=gltf.accessors[POSITION].count
    function vertex(row) {
      const p=values(POSITION,row)
      const joints=values(JOINTS_0,row), weights=values(WEIGHTS_0,row)
      return joints.flatMap((j,l)=>{
        if(weights[l]<=0) return []
        const node=skin.joints[j], i=restByName.get(gltf.nodes[node].name.replace(/^Sousa_/,''))
        assert(i!==undefined)
        const m=values(skin.inverseBindMatrices,j)
        const offset=[0,1,2].map(a=>m[a]*p[0]+m[4+a]*p[1]+m[8+a]*p[2]+m[12+a])
        return [{node,nativeIndex:i,offset,w:weights[l]}]
      })
    }
    for(let k=0;k<8;k++) selected.push(vertex(Math.floor((k+.5)*count/8)))
    if(process.argv[4] && n.name==='Shoes') for(let k=0;k<count;k++) {
      const weights=vertex(k)
      const dominant=weights.reduce((a,b)=>a.w>b.w?a:b)
      const name=rest[dominant.nativeIndex].name
      assert(/^(Left|Right)/.test(name),'Shoe vertex has no dominant side')
      shoes[Number(name.startsWith('Right'))].push(weights)
    }
  }
}
const parents=new Int32Array(gltf.nodes.length).fill(-1)
for(const [i,n] of gltf.nodes.entries()) for(const child of n.children??[]) parents[child]=i
const settle=Number(process.argv[3]??60)
player.reset()
for(let i=0;i<settle;i++) player.step(0,0)
const events={up:[0,1],down:[0,-1],left:[1,0],right:[-1,0],'':[0,0]}
let squared=0, worst=0, count=0
assert(Math.abs(native.length-full.length)<=1,'Native rig sample count differs')
for(const [i,row] of native.slice(0,full.length).entries()) {
  assert.equal(row.tick,full[i].tick)
  const predicted=[], reference=full[i].bones
  const resolvePose=node=>{
    if(predicted[node]) return predicted[node]
    const n=gltf.nodes[node], index=links.get(n.name)
    if(index!==undefined) {
      const s=player.state, p=7+3*index, q=4*index
      return predicted[node]=[[s[p]-s[0],s[p+1],s[p+2]-s[1]],player.orientations.subarray(q,q+4)]
    }
    const local=n.translation??[0,0,0], rotation=n.rotation??[0,0,0,1], parent=parents[node]
    if(parent<0) return predicted[node]=[local,rotation]
    const [origin,basis]=resolvePose(parent)
    return predicted[node]=[add(origin,rotate(basis,local)),mul(basis,rotation)]
  }
  for(const vertex of selected) {
    const delta=[0,0,0]
    for(const {node,nativeIndex,offset,w} of vertex) {
      const [p,q]=resolvePose(node), k=nativeIndex*7
      const target=add(reference.slice(k,k+3),rotate(reference.slice(k+3,k+7),offset))
      const sdk=add(p,rotate(q,offset))
      for(let j=0;j<3;j++) delta[j]+=w*(sdk[j]-target[j]+row.position[j])
    }
    const error=Math.hypot(...delta)
    squared+=error*error
    worst=Math.max(worst,error)
    count++
  }
  player.step(...(row.stick??events[row.next_input]))
}
const rms=Math.sqrt(squared/count)
console.log(JSON.stringify({frames:full.length,sampledVertices:selected.length,skinComparisons:count,rmsMm:rms*1000,worstMm:worst*1000}))
assert(rms<.01 && worst<.05,'Original VRM skin differs from Godot')
// Lowest skinned shoe vertex above the flat world floor (y=0). ToeBase is
// inside the shoe and can sit far above the floor even at double support.
if(process.argv[4]) {
  assert(shoes.every(vertices=>vertices.length>0),'Missing original shoe geometry')
  const frames=full.map(({tick,bones})=>{
    const sole=shoes.map(vertices=>Math.min(...vertices.map(vertex=>vertex.reduce((sum,{nativeIndex,offset,w})=>{
      const k=nativeIndex*7, [x,y,z,r]=bones.slice(k+3,k+7)
      const height=2*(x*y+r*z)*offset[0]+(1-2*(x*x+z*z))*offset[1]+2*(y*z-r*x)*offset[2]
      return sum+w*(bones[k+1]+height)
    },0))))
    return {tick,sole,toe:['Left','Right'].map(side=>native[tick].bones_world[side+'Toes'][1])}
  })
  await writeFile(process.argv[4],JSON.stringify({shoeVertices:shoes.map(s=>s.length),frames}))
  const rendered=await lines(trace+'.soles.jsonl')
  const maxError=Math.max(...rendered.flatMap(r=>r.sole.map((value,i)=>Math.abs(value-frames[r.tick].sole[i]))))
  assert(maxError<.0005,'Recorded Godot physics tick must match the GPU-skinned shoe')
  console.log(JSON.stringify({gpuSamples:rendered.length,maxSoleErrorMm:maxError*1000}))
  console.log(JSON.stringify({initial:frames[0],shoeVertices:shoes.map(s=>s.length)}))
}
