import path from 'path'
import { hashV1 } from '@dcl/hashing'

import { concurrentMap } from './promise-utils'
import type { IFile } from './scene-validations'

const GLB_MAGIC = 0x46546c67
const GLB_JSON_CHUNK = 0x4e4f534a
// the 12-byte header, then the length and type of the first chunk
const GLB_JSON_START = 20

type GltfDocument = { json: any; serialize(): Buffer }

function parseJsonObject(bytes: Buffer) {
  const json = JSON.parse(bytes.toString('utf8'))
  return json !== null && typeof json === 'object' ? json : null
}

/** Reads a .gltf or .glb, or returns null when it is neither: a deploy never fails over a model it can't read. */
function readGltf({ path: file, content }: IFile): GltfDocument | null {
  try {
    if (/\.gltf$/i.test(file)) {
      const json = parseJsonObject(content)
      return json && { json, serialize: () => Buffer.from(JSON.stringify(json)) }
    }
    if (!/\.glb$/i.test(file) || content.length < GLB_JSON_START) return null

    const end = content.readUInt32LE(8)
    const jsonEnd = GLB_JSON_START + content.readUInt32LE(12)
    if (
      content.readUInt32LE(0) !== GLB_MAGIC ||
      content.readUInt32LE(4) !== 2 ||
      content.readUInt32LE(16) !== GLB_JSON_CHUNK ||
      jsonEnd > end ||
      end > content.length
    ) {
      return null
    }
    const json = parseJsonObject(content.subarray(GLB_JSON_START, jsonEnd))
    return json && { json, serialize: () => writeGlb(json, content.subarray(jsonEnd, end)) }
  } catch {
    return null
  }
}

function writeGlb(json: unknown, otherChunks: Buffer): Buffer {
  const text = Buffer.from(JSON.stringify(json))
  // chunks are aligned to 4 bytes, and the JSON one is padded with spaces
  const jsonChunk = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, ' ')])
  const header = Buffer.alloc(GLB_JSON_START)
  header.writeUInt32LE(GLB_MAGIC, 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(GLB_JSON_START + jsonChunk.length + otherChunks.length, 8)
  header.writeUInt32LE(jsonChunk.length, 12)
  header.writeUInt32LE(GLB_JSON_CHUNK, 16)
  return Buffer.concat([header, jsonChunk, otherChunks])
}

/** The scene file a glTF uri names, as a key of the files by lower case path; null for data: and absolute uris. */
function resolveUri(gltfPath: string, uri: unknown): string | null {
  if (typeof uri !== 'string' || /^([a-z][a-z0-9+.-]*:|[\\/])/i.test(uri)) return null
  let decoded = uri
  try {
    decoded = decodeURIComponent(uri)
  } catch {
    // a stray % is part of the name
  }
  // some exporters write Windows separators, and the Explorer takes them
  return path.posix.join(path.posix.dirname(gltfPath), decoded.replace(/\\/g, '/')).toLowerCase()
}

/**
 * Points the external images and buffers of each animated glTF at `<content hash>.<extension>` beside it,
 * and adds a file with that name and the same bytes. The files given are left as they are.
 *
 * A player who receives a scene emote loads the clip by its hash, without the scene's file map. A relative
 * uri is only resolvable there when it carries the hash of the file it names. Other models load by path, and
 * keep their uris: the Explorer shares an image between folders by its path.
 */
export async function nameGltfResourcesByHash(files: IFile[]): Promise<IFile[]> {
  const byPath = new Map(files.map((file) => [file.path.toLowerCase(), file]))
  const hashes = new Map<IFile, Promise<string>>()
  const added = new Map<string, IFile>()

  function hashOf(file: IFile): Promise<string> {
    const hash = hashes.get(file) ?? hashV1(file.content)
    hashes.set(file, hash)
    return hash
  }

  const renamed = await concurrentMap(files, async (file) => {
    const gltf = readGltf(file)
    if (!gltf || !Array.isArray(gltf.json.animations) || gltf.json.animations.length === 0) return file

    const aliases: IFile[] = []
    let changed = false
    for (const resource of [gltf.json.images, gltf.json.buffers].filter(Array.isArray).flat()) {
      const target = byPath.get(resolveUri(file.path, resource?.uri) ?? '')
      if (!target) continue

      const name = `${await hashOf(target)}${path.posix.extname(target.path).toLowerCase()}`
      const uri = encodeURIComponent(name)
      if (resource.uri === uri) continue

      aliases.push({ ...target, path: path.posix.join(path.posix.dirname(file.path), name) })
      resource.uri = uri
      changed = true
    }
    if (!changed) return file

    let content: Buffer
    try {
      content = gltf.serialize()
    } catch {
      // JSON.parse takes deeper nesting than JSON.stringify
      return file
    }
    for (const alias of aliases) {
      const key = alias.path.toLowerCase()
      if (!byPath.has(key)) added.set(key, alias)
    }
    return { ...file, content, size: content.length }
  })

  return [...renamed, ...added.values()]
}
