// Run from the viewer directory with node spatial-review.mjs, then use spatial-review.py.
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildLibrary } from './library.mjs'
import { adaptGasp } from './adapt-gasp.mjs'

const local = resolve(import.meta.dirname, '../.local')
const out = resolve(process.argv[2] ?? join(local, 'spatial-review'))
const installed = join(import.meta.dirname, 'node_modules/three/build/three.module.js')
const modulePath = await access(installed).then(() => installed, () => join(local, 'pivot-viewer-deps/node_modules/three/build/three.module.js'))
const T = await import(pathToFileURL(modulePath))
const { files, sources } = await buildLibrary(local)
sources.push(...await adaptGasp(files, sources, T))
const labels = { hips: ['pelvis', 'Hips'], neck: ['neck_01', 'Neck'], head: ['head', 'Head'] }
for (const [prefix, suffix] of [['Left','l'],['Right','r']]) {
  for (const [dcl, ue] of Object.entries({Arm:'upperarm',ForeArm:'lowerarm',Hand:'hand',UpLeg:'thigh',Leg:'calf',Foot:'foot',ToeBase:'ball'})) {
    labels[prefix+dcl] = [ue+'_'+suffix, prefix+dcl]
  }
}

function accessor(doc, raw, start, id) {
  const a = doc.accessors[id], view = doc.bufferViews[a.bufferView]
  const width = {SCALAR:1,VEC3:3,VEC4:4,MAT4:16}[a.type]
  const size = {5126:4,5125:4,5121:1,5123:2}[a.componentType]
  if (!width || !size || a.sparse) throw Error('Unsupported accessor '+id)
  const offset = start + (a.byteOffset ?? 0) + (view.byteOffset ?? 0)
  return Array.from({length:a.count}, (_, i) => Array.from({length:width}, (_, j) => {
    const n = offset+i*(view.byteStride ?? width*size)+j*size
    if (a.componentType === 5126) return raw.readFloatLE(n)
    const v = raw.readUIntLE(n,size)
    return a.normalized ? v/(2**(8*size)-1) : v
  }))
}

async function makeRig(model) {
  const raw = await readFile(model)
  const bytes = raw.readUInt32LE(12)
  const doc = JSON.parse(raw.subarray(20,20+bytes))
  const get = id => accessor(doc,raw,28+bytes,id)
  const nodes = doc.nodes.map(n => {
    const o = new T.Object3D()
    if (n.translation) o.position.fromArray(n.translation)
    if (n.rotation) o.quaternion.fromArray(n.rotation)
    if (n.scale) o.scale.fromArray(n.scale)
    o.name = n.name ?? ''
    return o
  })
  doc.nodes.forEach((n,i) => n.children?.forEach(j => nodes[i].add(nodes[j])))
  const g = new T.Group()
  doc.scenes[doc.scene ?? 0].nodes.forEach(i => g.add(nodes[i]))
  const lookup = new Map(nodes.map(b => [b.name,b]))
  const parts = [], indices = []
  let count = 0
  for (const node of doc.nodes.filter(n => n.mesh !== undefined && n.skin !== undefined)) {
    const skin = doc.skins[node.skin]
    const inv = get(skin.inverseBindMatrices).map(x => new T.Matrix4().fromArray(x))
    for (const p of doc.meshes[node.mesh].primitives) {
      if ((p.mode ?? 4) !== 4) throw Error('Expected triangles')
      const a = p.attributes
      const points = get(a.POSITION), joints = get(a.JOINTS_0), weights = get(a.WEIGHTS_0)
      for (const [index] of get(p.indices)) indices.push(count+index)
      count += points.length
      parts.push({points,joints,weights,skin,inv})
    }
  }
  function geometry() {
    const result = new Float32Array(count*3)
    let at = 0
    for (const {points,joints,weights,skin,inv} of parts) {
      const matrices = skin.joints.map((n,i) => new T.Matrix4().multiplyMatrices(nodes[n].matrixWorld,inv[i]).elements)
      for (const [i,[x,y,z]] of points.entries()) {
        for (let k=0;k<4;k++) {
          const w=weights[i][k]; if (!w) continue
          const m=matrices[joints[i][k]]
          for (let axis=0;axis<3;axis++) result[at+axis] += w*(m[axis]*x + m[4+axis]*y + m[8+axis]*z + m[12+axis])
        }
        at += 3
      }
    }
    return result
  }
  return {g,lookup,indices:Uint32Array.from(indices),geometry}
}

await mkdir(out,{recursive:true})
const meta = { frames:[52,64,72,84,104], rigs:{} }
for (const id of ['gasp-full','dcl-gasp-full']) {
  const source = sources.find(s => s.id === id), native = source.rig === 'gasp'
  const {g,lookup,indices,geometry} = await makeRig(files.get(source.model.slice(8)))
  const joints = source.bones.map((name,i) => native && i===0 ? undefined : lookup.get(name))
  const landmarks = Object.fromEntries(Object.entries(labels).map(([label,[ue,dcl]]) => [label,lookup.get(native?ue:'Avatar_'+dcl)]))
  await writeFile(join(out,id+'.indices'),Buffer.from(indices.buffer))
  const coordinates = meta.rigs[id] = {}
  for (const clip of source.clips) {
    const raw = files.get(clip.pose.slice(8))
    const data = new Float32Array(raw.buffer,raw.byteOffset,raw.byteLength/4)
    const rows = coordinates[clip.name] = []
    for (const frame of meta.frames) {
      joints.forEach((bone,i) => {
        if (!bone) return
        const n = (frame*joints.length+i)*7
        if (native) {
          bone.position.set(data[n],data[n+2],data[n+1]).multiplyScalar(.01)
          bone.quaternion.set(-data[n+3],-data[n+5],-data[n+4],data[n+6]).normalize()
        } else {
          bone.position.fromArray(data,n)
          bone.quaternion.fromArray(data,n+3)
        }
      })
      // Track the common root in X/Z. Preserve source heading and the world floor in every camera.
      g.position.set(0,clip.root[frame][2],0)
      g.rotation.y = clip.root[frame][4]
      g.updateMatrixWorld(true)
      const vertices = geometry()
      const key=id+'-'+clip.side+'-'+frame+'.vertices'
      await writeFile(join(out,key),Buffer.from(vertices.buffer))
      const points=Object.fromEntries(Object.entries(landmarks).map(([name,node]) => [name,node.getWorldPosition(new T.Vector3()).toArray()]))
      rows.push({frame,key,points,root:clip.root[frame]})
    }
  }
}
await writeFile(join(out,'spatial-review.json'),JSON.stringify(meta))
console.log(out)
