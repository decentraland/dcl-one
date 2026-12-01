import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const local=resolve(import.meta.dirname,'../../.local'), output=resolve(local,'sousa-skin')
async function glb(path) {
  const bytes=await readFile(path), jsonSize=bytes.readUInt32LE(12)
  return [JSON.parse(bytes.subarray(20,20+jsonSize)),bytes.subarray(28+jsonSize)]
}
const [model,geometry]=await glb(resolve(output,'original.glb'))
const [vrm,textures]=await glb(resolve(local,'sousa-reference/godot-motion-matching-demo-master/animation/three-vrm-girl.vrm'))
const skeleton=JSON.parse(await readFile(resolve(output,'skeleton.json')))
const {meshes}=JSON.parse(await readFile(resolve(output,'display.json')))
const {rig}=JSON.parse(await readFile(resolve(local,'sousa-port-data/samples.json')))
const binary=[geometry]
let bytes=geometry.byteLength
const images=[]
for (const image of vrm.images) {
  const original=vrm.bufferViews[image.bufferView], index=model.bufferViews.length
  const data=textures.subarray(original.byteOffset??0,(original.byteOffset??0)+original.byteLength)
  const align=(4-bytes%4)%4
  if(align) { binary.push(Buffer.alloc(align)); bytes+=align }
  model.bufferViews.push({buffer:0,byteOffset:bytes,byteLength:data.length})
  binary.push(data); bytes+=data.length
  images.push({...image,bufferView:index})
}
model.images=images
model.textures=vrm.textures
model.samplers=vrm.samplers
model.materials=model.materials.map(m=>{
  const material=vrm.materials.find(v=>v.name===m.name || v.name+'2'===m.name)
  assert(material,'Missing VRM material '+m.name)
  return material
})
model.extensionsUsed=['KHR_materials_unlit']
delete model.extensionsRequired
delete model.extensions
model.asset.extras={source:'Sousa Godot Motion Matching demo',vrm:vrm.extensions.VRM.meta}
const bones=[]
const nodes=model.nodes, scene=model.scenes[model.scene??0]
for (const n of nodes) {
  const render=meshes[n.name]
  if(!render || n.mesh===undefined) continue
  if(!(render.layers&4) || !render.visible) delete n.mesh
  else if(render.weights.length) n.weights=render.weights
}
for (const joint of rig) {
  const index=nodes.findIndex(n=>n.name===joint.name)
  const bind=skeleton.find(b=>b.name===joint.name)
  assert(index>=0 && bind,'Godot rig missing '+joint.name)
  const node=nodes[index], parent=nodes.find(n=>n.children?.includes(index))
  if(parent) parent.children=parent.children.filter(child=>child!==index)
  assert(!scene.nodes.includes(index))
  scene.nodes.push(index)
  node.translation=bind.position
  node.rotation=bind.rotation
  node.name='Sousa_'+joint.name
  bones.push(node.name)
}
// A skin with disjoint controllable roots cannot declare a single skeleton ancestor.
for(const skin of model.skins) delete skin.skeleton
for(const n of nodes) if(!n.children?.length) delete n.children
model.buffers=[{byteLength:bytes}]
const json=Buffer.from(JSON.stringify(model)), text=Buffer.alloc(Math.ceil(json.length/4)*4,32)
json.copy(text)
binary.push(Buffer.alloc((4-bytes%4)%4))
const blob=Buffer.concat(binary)
const header=Buffer.alloc(20), chunk=Buffer.alloc(8)
header.write('glTF');header.writeUInt32LE(2,4);header.writeUInt32LE(28+text.length+blob.length,8)
header.writeUInt32LE(text.length,12);header.write('JSON',16)
chunk.writeUInt32LE(blob.length);chunk.write('BIN\0',4)
await writeFile(resolve(output,'Sousa.glb'),Buffer.concat([header,text,chunk,blob]))
await writeFile(resolve(output,'sousa-skin-bind.ts'),'export default '+JSON.stringify(bones)+'\n')
console.log(JSON.stringify({controlled:bones.length,meshNodes:nodes.filter(n=>n.mesh!==undefined).length,images:images.length,bytes}))
