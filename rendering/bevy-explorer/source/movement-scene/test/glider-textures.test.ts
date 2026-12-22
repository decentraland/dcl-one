import { hashV1 } from '@dcl/hashing'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isLfsPointer } from '../../scripts/lfs-pointer.mjs'
import { planSharedTextures, shareTextures } from '../scripts/share-glider-textures.mjs'

const png = (content: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(content)])

type Clip = {
  images: { uri?: string; bufferView?: number }[]
  accessors: { bufferView: number }[]
  bufferViews: { byteOffset: number; byteLength: number }[]
  buffers: { byteLength: number }[]
}

function chunks(glb: Buffer): { json: Clip; bin: Buffer } {
  const length = glb.readUInt32LE(12)
  return { json: JSON.parse(glb.toString('utf8', 20, 20 + length)), bin: glb.subarray(28 + length) }
}

/** A clip with an image embedded before its animation data, or in a file beside it. */
function clip(image: Buffer | string, animation: string): Buffer {
  const parts = typeof image === 'string' ? [Buffer.from(animation)] : [image, Buffer.from(animation)]
  const bin: Buffer[] = []
  const bufferViews = parts.map((part) => {
    const byteOffset = bin.reduce((sum, bytes) => sum + bytes.length, 0)
    bin.push(part, Buffer.alloc(-part.length & 3))
    return { buffer: 0, byteOffset, byteLength: part.length }
  })
  const data = Buffer.concat(bin)
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' },
    images: [typeof image === 'string' ? { uri: image } : { mimeType: 'image/png', bufferView: 0 }],
    accessors: [{ bufferView: parts.length - 1 }],
    bufferViews,
    buffers: [{ byteLength: data.length }]
  }))
  const text = Buffer.concat([json, Buffer.alloc(-json.length & 3, ' ')])
  const header = Buffer.alloc(20)
  header.write('glTF')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(28 + text.length + data.length, 8)
  header.writeUInt32LE(text.length, 12)
  header.write('JSON', 16)
  const binHeader = Buffer.alloc(8)
  binHeader.writeUInt32LE(data.length)
  binHeader.write('BIN\0', 4)
  return Buffer.concat([header, text, binHeader, data])
}

test('sharing the textures moves embedded and renamed images into one file per content hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glider-textures-'))
  try {
    const image = png('wing')
    const name = (await hashV1(image)) + '.png'
    const unused = (await hashV1(png('old wing'))) + '.png'
    writeFileSync(join(dir, 'Gliding_A.glb'), clip(image, 'first clip'))
    writeFileSync(join(dir, 'Gliding_B.glb'), clip('wing.png', 'second'))
    writeFileSync(join(dir, 'wing.png'), image)
    writeFileSync(join(dir, unused), png('old wing'))

    await shareTextures(dir)

    // the artist's own file stays, the one the script had named goes
    assert.deepEqual(readdirSync(dir).sort(), ['Gliding_A.glb', 'Gliding_B.glb', name, 'wing.png'].sort())
    assert.deepEqual(readFileSync(join(dir, name)), image)
    for (const [file, animation] of [['Gliding_A.glb', 'first clip'], ['Gliding_B.glb', 'second']]) {
      const glb = readFileSync(join(dir, file))
      const { json, bin } = chunks(glb)
      assert.equal(glb.readUInt32LE(8), glb.length, file)
      assert.deepEqual(json.images.map(({ uri, bufferView }) => ({ uri, bufferView })), [{ uri: name, bufferView: undefined }])
      assert.equal(json.bufferViews.length, 1, file)
      const view = json.bufferViews[json.accessors[0].bufferView]
      assert.equal(bin.toString('utf8', view.byteOffset, view.byteOffset + view.byteLength), animation)
      assert.equal(json.buffers[0].byteLength, bin.length, file)
    }
    const again = await planSharedTextures(dir)
    assert.deepEqual([again.writes.size, again.removes], [0, []])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a clip that cannot be read leaves every file as it was', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glider-textures-'))
  try {
    const first = clip(png('wing'), 'first clip')
    writeFileSync(join(dir, 'Gliding_A.glb'), first)
    writeFileSync(join(dir, 'Gliding_B.glb'), 'version https://git-lfs.github.com/spec/v1\n')
    await assert.rejects(shareTextures(dir), /Gliding_B\.glb is a Git LFS pointer/)
    assert.deepEqual(readdirSync(dir).sort(), ['Gliding_A.glb', 'Gliding_B.glb'])
    assert.deepEqual(readFileSync(join(dir, 'Gliding_A.glb')), first)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gliding clips share the same four texture files by scene path and content hash', async (t) => {
  const dir = join('assets', 'animations')
  const files = readdirSync(dir)
  const clips = files.filter((file) => /^Gliding_.*\.glb$/.test(file))
  const textures = files.filter((file) => /^baf[a-z2-7]+\.png$/.test(file)).sort()
  assert.equal(clips.length, 7)
  assert.equal(textures.length, 4)

  const assets = [...clips, ...textures].map((file) => ({ file, bytes: readFileSync(join(dir, file)) }))
  const missing = assets.filter(({ bytes }) => isLfsPointer(bytes))
  if (!process.env.CI && missing.length === assets.length) {
    t.diagnostic('Git LFS pointers only. Run with Git LFS assets to check the image references.')
    return
  }
  assert.equal(missing.length, 0, `Fetch Git LFS content for ${missing.map(({ file }) => file).join(', ')}`)

  for (const { file, bytes } of assets) {
    if (file.endsWith('.png')) {
      assert.equal(bytes.readUInt32BE(0), 0x89504e47, file)
      // A remote clip loaded by hash resolves its sibling URI as a content hash.
      assert.equal(file, (await hashV1(bytes)) + '.png')
      continue
    }
    assert.equal(bytes.toString('ascii', 0, 4), 'glTF', file)
    assert.equal(bytes.toString('ascii', 16, 20), 'JSON', file)
    const { images } = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
    const paths = images.map((image: { uri: string; bufferView?: number }) => {
      assert.equal(image.bufferView, undefined, file)
      return image.uri
    })
    assert.deepEqual(paths.sort(), textures, file)
  }
  const plan = await planSharedTextures(dir)
  assert.deepEqual([[...plan.writes.keys()], plan.removes], [[], []], 'run pnpm run share-glider-textures')
})
