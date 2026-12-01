// delfem2 DrawBone_Octahedron: four-sided ring at 20% of each original BVH offset, radius 10%.
import { readFile,writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const directory=resolve(import.meta.dirname,'../../.local/simple-port-build')
const db=await readFile(resolve(directory,'simple.db'))
const count=db.readInt32LE(8)
if(count!==38) throw Error('Unexpected Simple BVH skeleton')
const add=(a,b)=>a.map((v,i)=>v+b[i])
const sub=(a,b)=>a.map((v,i)=>v-b[i])
const scale=(a,k)=>a.map(v=>v*k)
const cross=([x,y,z],[a,b,c])=>[y*c-z*b,z*a-x*c,x*b-y*a]
const unit=v=>scale(v,1/Math.hypot(...v))
const sections=new Map(), world=[]
for(let child=0;child<count;child++) {
  const address=356+child*28, parent=db.readInt32LE(address)
  const d=Array.from({length:3},(_,j)=>db.readDoubleLE(address+4+j*8)*.01)
  world.push(parent<0 ? d : add(world[parent],d))
  const length=Math.hypot(...d)
  // delfem2 ignores missing parents. Co-located end sites add no visible triangles.
  if(parent<0 || length<1e-8) continue
  const section=sections.get(parent)??{points:[],normals:[],lines:[]}
  sections.set(parent,section)
  const z=unit(d)
  let x=cross([0,1,0],z)
  if(Math.hypot(...x)<1e-10) x=cross([1,0,0],z)
  x=unit(x)
  const y=cross(z,x), start=[0,0,0]
  const ring=Array.from({length:4},(_,k)=>add(scale(d,.2),scale(add(scale(x,Math.sin(k*Math.PI/2)),
    scale(y,Math.cos(k*Math.PI/2))),length*.1)))
  for(let k=0;k<4;k++) {
    const a=ring[k],b=ring[(k+1)%4]
    for (const triangle of [[start,a,b],[d,b,a]]) {
      const [p,q,r]=triangle, normal=unit(cross(sub(q,p),sub(r,p)))
      section.points.push(...triangle)
      section.normals.push(normal,normal,normal)
    }
    section.lines.push(start,a,d,a,a,b)
  }
}
const gltf={asset:{version:'2.0',generator:'Simple Motion Matching / delfem2 octahedron renderer'},
  scene:0,scenes:[{nodes:[]}],nodes:[],meshes:[],accessors:[],bufferViews:[],buffers:[],
  extensionsUsed:['KHR_materials_unlit'],materials:[
    {name:'Native shaded faces',pbrMetallicRoughness:{baseColorFactor:[.9,.66,.38,1],metallicFactor:0,roughnessFactor:1},doubleSided:true},
    {name:'Native outlines',pbrMetallicRoughness:{baseColorFactor:[0,0,0,1],metallicFactor:0,roughnessFactor:1},extensions:{KHR_materials_unlit:{}}}]}
const buffers=[], links=[]
let byteLength=0
function addVectors(points) {
  const floats=Float32Array.from(points.flat()), b=Buffer.from(floats.buffer)
  const min=[0,1,2].map(i=>Math.min(...points.map(v=>v[i]))), max=[0,1,2].map(i=>Math.max(...points.map(v=>v[i])))
  const index=gltf.accessors.length
  gltf.bufferViews.push({buffer:0,byteOffset:byteLength,byteLength:b.length,target:34962})
  gltf.accessors.push({bufferView:index,componentType:5126,count:points.length,type:'VEC3',min,max})
  buffers.push(b);byteLength+=b.length
  return index
}
for(const [parent,s] of sections) {
  const i=gltf.nodes.length,name='SimpleBone_'+parent
  gltf.nodes.push({name,mesh:i,translation:world[parent]})
  gltf.scenes[0].nodes.push(i)
  links.push({name,parent})
  gltf.meshes.push({primitives:[
    {attributes:{POSITION:addVectors(s.points),NORMAL:addVectors(s.normals)},mode:4,material:0},
    {attributes:{POSITION:addVectors(s.lines)},mode:1,material:1}]})
}
gltf.buffers=[{byteLength}]
const json=Buffer.from(JSON.stringify(gltf)), chunk=Buffer.alloc(Math.ceil(json.length/4)*4,32)
json.copy(chunk)
const header=Buffer.alloc(20),tail=Buffer.alloc(8)
header.write('glTF');header.writeUInt32LE(2,4);header.writeUInt32LE(28+chunk.length+byteLength,8)
header.writeUInt32LE(chunk.length,12);header.write('JSON',16)
tail.writeUInt32LE(byteLength);tail.write('BIN\0',4)
await writeFile(resolve(directory,'Simple.glb'),Buffer.concat([header,chunk,tail,...buffers]))
await writeFile(resolve(directory,'simple-skin-bind.ts'),'export default '+JSON.stringify(links)+'\n')
console.log(links.length+' parent transforms, '+[...sections.values()].reduce((s,r)=>s+r.points.length/3,0)+' native triangles')
