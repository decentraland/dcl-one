import { readFile, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

const [source, output] = process.argv.slice(2)
assert(source && output, 'Usage: node itsashn-strip-rig.mjs <UAL1_Standard_RM.glb> <ItsAshn.glb>')
const file = await readFile(source)
assert.equal(file.toString('ascii', 0, 4), 'glTF')
assert.equal(file.readUInt32LE(4), 2)
const jsonLength = file.readUInt32LE(12)
const model = JSON.parse(file.toString('utf8', 20, 20 + jsonLength))
const sourceBin = file.subarray(28 + jsonLength)
assert.equal(model.buffers.length, 1)
assert.equal(model.extensionsUsed, undefined, 'This tool expects the uncompressed Quaternius rig')
delete model.animations
const accessors = model.accessors, views = model.bufferViews
model.accessors = []
model.bufferViews = []
const parts = []
const mapped = new Map()
let length = 0

function keep(i) {
  if (mapped.has(i)) return mapped.get(i)
  const a = {...accessors[i]}
  assert(!a.sparse, 'Unexpected sparse accessor')
  const view = views[a.bufferView]
  assert.equal(view.buffer, 0)
  a.bufferView = model.bufferViews.length
  model.bufferViews.push({...view, byteOffset: length})
  const offset = view.byteOffset ?? 0
  parts.push(sourceBin.subarray(offset, offset + view.byteLength), Buffer.alloc((-view.byteLength) & 3))
  length += (view.byteLength + 3) & ~3
  const out = model.accessors.length
  model.accessors.push(a)
  mapped.set(i, out)
  return out
}

for (const mesh of model.meshes) for (const p of mesh.primitives) {
  for (const key of Object.keys(p.attributes)) p.attributes[key] = keep(p.attributes[key])
  for (const target of p.targets ?? []) {
    for (const key of Object.keys(target)) target[key] = keep(target[key])
  }
  if (p.indices !== undefined) p.indices = keep(p.indices)
}
for (const skin of model.skins) skin.inverseBindMatrices = keep(skin.inverseBindMatrices)
assert(!model.images, 'This rig should have only solid-color materials')
model.buffers[0].byteLength = length
const json = Buffer.from(JSON.stringify(model))
const paddedLength = (json.length + 3) & ~3
const header = Buffer.alloc(20)
header.write('glTF')
header.writeUInt32LE(2, 4)
header.writeUInt32LE(28 + paddedLength + length, 8)
header.writeUInt32LE(paddedLength, 12)
header.write('JSON', 16)
const bin = Buffer.alloc(8)
bin.writeUInt32LE(length)
bin.write('BIN', 4)
await writeFile(output, Buffer.concat([header, json, Buffer.alloc(paddedLength - json.length, 32), bin, ...parts]))
console.log(`ItsAshn rig ${file.length} → ${28 + paddedLength + length} bytes, ${model.nodes.length} nodes`)
