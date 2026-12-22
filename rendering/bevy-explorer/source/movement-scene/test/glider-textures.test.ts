import { hashV1 } from '@dcl/hashing'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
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

describe('when sharing the textures of the glide clips', () => {
  let dir: string
  let image: Buffer
  let embeddedClip: Buffer

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'glider-textures-'))
    image = png('wing')
    embeddedClip = clip(image, 'first clip')
    writeFileSync(join(dir, 'Gliding_A.glb'), embeddedClip)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  describe('and one clip embeds the image that another reads from a file', () => {
    let sharedName: string
    let clips: { bytes: Buffer; json: Clip; bin: Buffer }[]

    beforeEach(async () => {
      sharedName = `${await hashV1(image)}.png`
      writeFileSync(join(dir, 'Gliding_B.glb'), clip('wing.png', 'second'))
      writeFileSync(join(dir, 'wing.png'), image)
      writeFileSync(join(dir, `${await hashV1(png('old wing'))}.png`), png('old wing'))
      await shareTextures(dir)
      clips = ['Gliding_A.glb', 'Gliding_B.glb'].map((file) => {
        const bytes = readFileSync(join(dir, file))
        return { bytes, ...chunks(bytes) }
      })
    })

    it('should write the image once, named by its content hash', () => {
      assert.deepEqual(readFileSync(join(dir, sharedName)), image)
    })

    it('should delete the unused image it had named and keep the source image', () => {
      assert.deepEqual(readdirSync(dir).sort(), ['Gliding_A.glb', 'Gliding_B.glb', sharedName, 'wing.png'].sort())
    })

    it('should reference the shared image from every clip', () => {
      assert.deepEqual(clips.map(({ json }) => json.images.map(({ uri, bufferView }) => ({ uri, bufferView }))), [
        [{ uri: sharedName, bufferView: undefined }],
        [{ uri: sharedName, bufferView: undefined }]
      ])
    })

    it('should keep the animation data of every clip', () => {
      assert.deepEqual(clips.map(({ json, bin }) => {
        const view = json.bufferViews[json.accessors[0].bufferView]
        return bin.toString('utf8', view.byteOffset, view.byteOffset + view.byteLength)
      }), ['first clip', 'second'])
    })

    it('should drop the embedded image from the binary data and update the lengths', () => {
      assert.deepEqual(
        clips.map(({ bytes, json }) => [json.bufferViews.length, json.buffers[0].byteLength, bytes.readUInt32LE(8)]),
        clips.map(({ bytes, bin }) => [1, bin.length, bytes.length])
      )
    })

    it('should have nothing left to do on a second run', async () => {
      assert.deepEqual(await planSharedTextures(dir), { writes: new Map(), removes: [] })
    })
  })

  describe('and a clip is a Git LFS pointer', () => {
    beforeEach(() => {
      writeFileSync(join(dir, 'Gliding_B.glb'), 'version https://git-lfs.github.com/spec/v1\n')
    })

    it('should fail and name the clip', async () => {
      await assert.rejects(shareTextures(dir), /Gliding_B\.glb is a Git LFS pointer/)
    })

    it('should leave the other clip as it was', async () => {
      await assert.rejects(shareTextures(dir))
      assert.deepEqual([readdirSync(dir).sort(), readFileSync(join(dir, 'Gliding_A.glb'))], [['Gliding_A.glb', 'Gliding_B.glb'], embeddedClip])
    })
  })
})

const animations = join('assets', 'animations')
const checkedIn = readdirSync(animations).filter((file) => /^(Gliding_.*\.glb|baf[a-z2-7]+\.png)$/.test(file))
// a partial checkout, or any pointer in CI, runs the tests and fails
const pointersOnly = !process.env.CI && checkedIn.every((file) => isLfsPointer(readFileSync(join(animations, file))))

describe('when the checked-in glide clips are loaded', { skip: pointersOnly && 'Run with the Git LFS assets checked out' }, () => {
  let clips: string[]
  let textures: string[]

  beforeEach(() => {
    clips = checkedIn.filter((file) => file.endsWith('.glb')).sort()
    textures = checkedIn.filter((file) => file.endsWith('.png')).sort()
  })

  it('should have the Git LFS content of every file', () => {
    assert.deepEqual(checkedIn.filter((file) => isLfsPointer(readFileSync(join(animations, file)))), [])
  })

  it('should have seven clips and four textures', () => {
    assert.deepEqual([clips.length, textures.length], [7, 4])
  })

  it('should have each texture named by its content hash, which a clip loaded by hash requests', async () => {
    assert.deepEqual(await Promise.all(textures.map(async (file) => `${await hashV1(readFileSync(join(animations, file)))}.png`)), textures)
  })

  it('should reference the same four textures from every clip', () => {
    assert.deepEqual(
      clips.map((file) => chunks(readFileSync(join(animations, file))).json.images.map(({ uri }) => uri).sort()),
      clips.map(() => textures)
    )
  })

  it('should leave nothing for the share-glider-textures script to do', async () => {
    assert.deepEqual(await planSharedTextures(animations), { writes: new Map(), removes: [] })
  })
})
