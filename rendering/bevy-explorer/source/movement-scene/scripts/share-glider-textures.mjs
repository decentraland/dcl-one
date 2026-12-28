// Moves the images embedded in the glide clips (`Gliding_*.glb`) into files the clips share, named after the
// image. An image embedded in each clip would be uploaded to the GPU once per clip. Run it after exporting the
// clips again, with the Git LFS assets checked out:
//
//   pnpm run share-glider-textures
//
// Every clip is read and checked before the first write.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLfsPointer } from '../../scripts/lfs-pointer.mjs'

const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47])

const padded = (length) => Math.ceil(length / 4) * 4

function readGlb(name, bytes) {
  if (isLfsPointer(bytes)) throw new Error(`${name} is a Git LFS pointer: run git lfs pull`)
  if (bytes.toString('latin1', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2) throw new Error(`${name} is not a glTF 2 binary`)
  let json
  let bin
  for (let at = 12; at < bytes.length; ) {
    const length = bytes.readUInt32LE(at)
    const type = bytes.readUInt32LE(at + 4)
    const chunk = bytes.subarray(at + 8, at + 8 + length)
    if (type === JSON_CHUNK) json = JSON.parse(chunk.toString('utf8'))
    else if (type === BIN_CHUNK) bin = chunk
    at += 8 + length
  }
  if (!json || !bin) throw new Error(`${name} has no JSON or no binary chunk`)
  if (json.buffers.length !== 1 || json.buffers[0].uri !== undefined) throw new Error(`${name} keeps data outside its binary chunk`)
  return { json, bin }
}

function writeGlb(json, bin) {
  const text = Buffer.from(JSON.stringify(json))
  const jsonChunk = Buffer.alloc(padded(text.length), ' ')
  text.copy(jsonChunk)
  const binChunk = Buffer.alloc(padded(bin.length))
  bin.copy(binChunk)
  const header = Buffer.alloc(20)
  header.write('glTF', 'latin1')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(28 + jsonChunk.length + binChunk.length, 8)
  header.writeUInt32LE(jsonChunk.length, 12)
  header.writeUInt32LE(JSON_CHUNK, 16)
  const binHeader = Buffer.alloc(8)
  binHeader.writeUInt32LE(binChunk.length)
  binHeader.writeUInt32LE(BIN_CHUNK, 4)
  return Buffer.concat([header, jsonChunk, binHeader, binChunk])
}

/** Rewrites each `bufferView` index under `value`, in the accessors, their sparse data and any extension. */
function remapViews(value, indices) {
  if (value === null || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (key === 'bufferView') value[key] = indices.get(child)
    else remapViews(child, indices)
  }
}

/** Drops the buffer views in `removed` and their bytes. */
function dropViews(json, bin, removed) {
  const indices = new Map()
  const views = []
  const parts = []
  let length = 0
  json.bufferViews.forEach((view, index) => {
    if (removed.has(index)) return
    const start = view.byteOffset ?? 0
    const bytes = Buffer.alloc(padded(view.byteLength))
    bin.copy(bytes, 0, start, start + view.byteLength)
    indices.set(index, views.length)
    views.push({ ...view, byteOffset: length })
    parts.push(bytes)
    length += bytes.length
  })
  remapViews(json, indices)
  json.bufferViews = views
  json.buffers[0].byteLength = length
  return Buffer.concat(parts)
}

/** The files that sharing the embedded images of the clips in `dir` writes, by name; empty when no clip embeds one. */
export function planSharedTextures(dir) {
  const clips = readdirSync(dir).filter((file) => /^Gliding_.*\.glb$/.test(file)).sort()
  if (clips.length === 0) throw new Error(`no Gliding_*.glb in ${dir}`)
  const writes = new Map()
  for (const clip of clips) {
    const { json, bin } = readGlb(clip, readFileSync(join(dir, clip)))
    const embedded = new Set()
    for (const image of json.images ?? []) {
      if (image.bufferView === undefined) continue
      const { byteOffset = 0, byteLength } = json.bufferViews[image.bufferView]
      const bytes = Buffer.from(bin.subarray(byteOffset, byteOffset + byteLength))
      const label = `image ${image.name} of ${clip}`
      if (!/^\w+$/.test(image.name ?? '')) throw new Error(`${label} has no name to give its file`)
      if (!bytes.subarray(0, 4).equals(PNG_MAGIC)) throw new Error(`${label} is not a PNG`)
      const name = `${image.name}.png`
      if (writes.has(name) && !writes.get(name).equals(bytes)) throw new Error(`${label} is not the one another clip has under that name`)
      writes.set(name, bytes)
      embedded.add(image.bufferView)
      delete image.bufferView
      image.uri = name
    }
    if (embedded.size > 0) writes.set(clip, writeGlb(json, dropViews(json, bin, embedded)))
  }
  return writes
}

export function shareTextures(dir) {
  const writes = planSharedTextures(dir)
  for (const [name, bytes] of writes) writeFileSync(join(dir, name), bytes)
  return writes
}

if (process.argv[1]?.endsWith('share-glider-textures.mjs')) {
  const writes = shareTextures(join('assets', 'animations'))
  for (const [name, bytes] of writes) console.log(`wrote ${name} (${bytes.length} bytes)`)
  if (writes.size === 0) console.log('The glide clips already share their images.')
}
