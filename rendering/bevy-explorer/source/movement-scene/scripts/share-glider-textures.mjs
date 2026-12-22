// Moves the images of the glide clips (`Gliding_*.glb`) out of the clips and into files they share, each
// named `<CID>.png` after its bytes. Run it after exporting the clips again or editing one of the images:
//
//   pnpm run share-glider-textures
//
// An image can be embedded in a clip or be a file beside it, under any name. Every clip is read and checked
// before the first write. Images that no clip references any more are deleted if this script named them.
import { hashV1 } from '@dcl/hashing'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLfsPointer } from '../../scripts/lfs-pointer.mjs'

const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47])
const SHARED_IMAGE = /^baf[a-z2-7]+\.png$/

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

/** What sharing the images of the clips in `dir` changes: `writes` maps a file name to its new bytes, and
 *  `removes` names the shared images left without a clip. Both are empty when nothing is left to do. */
export async function planSharedTextures(dir) {
  const files = readdirSync(dir)
  const clips = files.filter((file) => /^Gliding_.*\.glb$/.test(file)).sort()
  if (clips.length === 0) throw new Error(`no Gliding_*.glb in ${dir}`)
  const writes = new Map()
  const used = new Set()
  for (const clip of clips) {
    const original = readFileSync(join(dir, clip))
    const { json, bin } = readGlb(clip, original)
    const embedded = new Set()
    let changed = false
    for (const image of json.images ?? []) {
      const view = image.bufferView === undefined ? undefined : json.bufferViews[image.bufferView]
      const start = view?.byteOffset ?? 0
      const bytes = view ? bin.subarray(start, start + view.byteLength) : readFileSync(join(dir, decodeURIComponent(image.uri)))
      const label = `image ${image.name ?? image.uri} of ${clip}`
      if (isLfsPointer(bytes)) throw new Error(`${label} is a Git LFS pointer: run git lfs pull`)
      if (!bytes.subarray(0, 4).equals(PNG_MAGIC)) throw new Error(`${label} is not a PNG`)
      const name = `${await hashV1(bytes)}.png`
      used.add(name)
      if (!files.includes(name) || !readFileSync(join(dir, name)).equals(bytes)) writes.set(name, Buffer.from(bytes))
      if (view) embedded.add(image.bufferView)
      if (view || image.uri !== name) changed = true
      delete image.bufferView
      image.uri = name
    }
    if (changed) writes.set(clip, writeGlb(json, embedded.size > 0 ? dropViews(json, bin, embedded) : bin))
  }
  return { writes, removes: files.filter((file) => SHARED_IMAGE.test(file) && !used.has(file)) }
}

export async function shareTextures(dir) {
  const plan = await planSharedTextures(dir)
  for (const [name, bytes] of plan.writes) writeFileSync(join(dir, name), bytes)
  for (const name of plan.removes) rmSync(join(dir, name))
  return plan
}

if (process.argv[1]?.endsWith('share-glider-textures.mjs')) {
  shareTextures(join('assets', 'animations')).then(({ writes, removes }) => {
    for (const [name, bytes] of writes) console.log(`wrote ${name} (${bytes.length} bytes)`)
    for (const name of removes) console.log(`deleted ${name}`)
    if (writes.size + removes.length === 0) console.log('The glide clips already share their images.')
  })
}
