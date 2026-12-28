import { hashV1 } from '@dcl/hashing'
import { nameGltfResourcesByHash } from '../../../packages/@dcl/sdk-commands/src/logic/gltf-resources'
import type { IFile } from '../../../packages/@dcl/sdk-commands/src/logic/scene-validations'

const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942

function file(path: string, content: Buffer | string): IFile {
  const bytes = Buffer.from(content as any)
  return { path, content: bytes, size: bytes.length }
}

function chunk(type: number, data: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32LE(data.length, 0)
  header.writeUInt32LE(type, 4)
  return Buffer.concat([header, data])
}

function glb(json: unknown, bin: Buffer): Buffer {
  const text = JSON.stringify(json)
  const chunks = [chunk(JSON_CHUNK, Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4))), chunk(BIN_CHUNK, bin)]
  const header = Buffer.alloc(12)
  header.write('glTF', 'latin1')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + chunks[0].length + chunks[1].length, 8)
  return Buffer.concat([header, ...chunks])
}

/** The JSON of a model that a player can receive by hash. */
function animated(json: Record<string, unknown>): string {
  return JSON.stringify({ ...json, animations: [{ name: 'wave' }] })
}

function find(files: IFile[], path: string): IFile | undefined {
  return files.find((candidate) => candidate.path === path)
}

describe('nameGltfResourcesByHash', () => {
  let files: IFile[]
  let result: IFile[]

  describe('when a .gltf names an external buffer and an image in a subfolder', () => {
    let bufferName: string
    let imageName: string

    beforeEach(async () => {
      const buffer = file('models/Emote.bin', 'buffer bytes')
      const image = file('models/textures/my body.PNG', 'image bytes')
      const model = file(
        'models/emote.gltf',
        animated({
          asset: { version: '2.0' },
          buffers: [{ uri: 'Emote.bin', byteLength: 12 }],
          images: [{ uri: 'textures/my%20body.PNG', name: 'body' }]
        })
      )
      bufferName = `${await hashV1(buffer.content)}.bin`
      imageName = `${await hashV1(image.content)}.png`
      files = [model, buffer, image]
      result = await nameGltfResourcesByHash(files)
    })

    it('should point both uris at siblings named by content hash and keep the rest of the document', () => {
      expect(JSON.parse(find(result, 'models/emote.gltf')!.content.toString())).toEqual({
        asset: { version: '2.0' },
        buffers: [{ uri: bufferName, byteLength: 12 }],
        images: [{ uri: imageName, name: 'body' }],
        animations: [{ name: 'wave' }]
      })
    })

    it('should add the bytes of each file under its hash name, beside the glTF', () => {
      expect([
        find(result, `models/${bufferName}`)?.content.toString(),
        find(result, `models/${imageName}`)?.content.toString()
      ]).toEqual(['buffer bytes', 'image bytes'])
    })

    it('should keep the files under their own names', () => {
      expect(result.slice(1, 3)).toEqual(files.slice(1))
    })

    it('should report the size of the rewritten glTF', () => {
      const model = find(result, 'models/emote.gltf')!
      expect(model.size).toBe(model.content.length)
    })

    it('should leave the files it was given unchanged', () => {
      expect(JSON.parse(files[0].content.toString()).images[0].uri).toBe('textures/my%20body.PNG')
    })

    describe('and it is applied again to its own result', () => {
      let again: IFile[]

      beforeEach(async () => {
        again = await nameGltfResourcesByHash(result)
      })

      it('should change nothing', () => {
        expect(again).toEqual(result)
      })
    })
  })

  describe('when a .glb names an external image next to its binary chunk', () => {
    let bin: Buffer
    let imageName: string
    let model: Buffer

    beforeEach(async () => {
      bin = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])
      const image = file('shared/skin.png', 'skin bytes')
      imageName = `${await hashV1(image.content)}.png`
      files = [
        file(
          'clips/run.glb',
          glb({ animations: [{}], buffers: [{ byteLength: 8 }], images: [{ uri: '../shared/skin.png' }] }, bin)
        ),
        image
      ]
      result = await nameGltfResourcesByHash(files)
      model = find(result, 'clips/run.glb')!.content
    })

    it('should write a valid container with the new uri and the same binary chunk', () => {
      expect(model).toEqual(glb({ animations: [{}], buffers: [{ byteLength: 8 }], images: [{ uri: imageName }] }, bin))
    })

    it('should add the image to the folder of the clip', () => {
      expect(find(result, `clips/${imageName}`)?.content.toString()).toBe('skin bytes')
    })
  })

  describe('when two clips in a folder share an image', () => {
    beforeEach(async () => {
      const clip = animated({ images: [{ uri: 'wing.png' }] })
      files = [file('a.gltf', clip), file('b.gltf', clip), file('wing.png', 'wing bytes')]
      result = await nameGltfResourcesByHash(files)
    })

    it('should add the image once', () => {
      expect(result).toHaveLength(files.length + 1)
    })
  })

  describe('when the uri and the file differ only in case', () => {
    beforeEach(async () => {
      files = [file('a.gltf', animated({ images: [{ uri: 'Wing.png' }] })), file('wing.PNG', 'wing bytes')]
      result = await nameGltfResourcesByHash(files)
    })

    it('should find the file, as the content server does', () => {
      expect(result).toHaveLength(files.length + 1)
    })
  })

  describe('when the uri has Windows separators', () => {
    beforeEach(async () => {
      files = [
        file('models/a.gltf', animated({ images: [{ uri: 'textures\\wood.png' }] })),
        file('models/textures/wood.png', 'wood bytes')
      ]
      result = await nameGltfResourcesByHash(files)
    })

    it('should find the file, as the Explorer does', () => {
      expect(result).toHaveLength(files.length + 1)
    })
  })

  describe('when models in different folders share an image', () => {
    let image: IFile

    beforeEach(() => {
      image = file('shared/wood.png', 'wood bytes')
    })

    describe('and none of them has animations', () => {
      beforeEach(async () => {
        const model = JSON.stringify({ images: [{ uri: '../shared/wood.png' }], animations: [] })
        files = [file('a/m.gltf', model), file('b/m.gltf', model), image]
        result = await nameGltfResourcesByHash(files)
      })

      it('should leave both naming the same file', () => {
        expect(result).toEqual(files)
      })
    })

    describe('and one of them has animations', () => {
      let imageName: string

      beforeEach(async () => {
        const json = { images: [{ uri: '../shared/wood.png' }] }
        imageName = `${await hashV1(image.content)}.png`
        files = [file('a/clip.gltf', animated(json)), file('b/m.gltf', JSON.stringify(json)), image]
        result = await nameGltfResourcesByHash(files)
      })

      it('should add the image beside the animated one only', () => {
        expect(result.map(({ path }) => path)).toEqual(['a/clip.gltf', 'b/m.gltf', 'shared/wood.png', `a/${imageName}`])
      })

      it('should leave the other one unchanged', () => {
        expect(find(result, 'b/m.gltf')).toEqual(files[1])
      })
    })
  })

  describe('when a model is nested too deep to be written again', () => {
    beforeEach(async () => {
      const depth = 200_000
      const extras = `${'['.repeat(depth)}${']'.repeat(depth)}`
      files = [
        file('a.gltf', `{"animations":[{}],"images":[{"uri":"wing.png"}],"extras":${extras}}`),
        file('wing.png', 'wing bytes')
      ]
      result = await nameGltfResourcesByHash(files)
    })

    it('should return the files as they are', () => {
      expect(result).toEqual(files)
    })
  })

  describe.each([
    ['is a data uri', animated({ images: [{ uri: 'data:image/png;base64,AAAA' }] })],
    ['is an absolute url', animated({ images: [{ uri: 'https://example.com/wing.png' }] })],
    ['is an absolute path', animated({ images: [{ uri: '/wing.png' }] })],
    ['is an absolute path with a backslash', animated({ images: [{ uri: '\\wing.png' }] })],
    ['names a file the scene does not have', animated({ images: [{ uri: 'missing.png' }] })],
    ['climbs out of the scene', animated({ images: [{ uri: '../../wing.png' }] })],
    ['is not a string', animated({ images: [{ uri: 7 }, null, {}], buffers: 'none' })]
  ])('when a uri %s', (_, content) => {
    beforeEach(async () => {
      files = [file('models/a.gltf', content), file('wing.png', 'wing bytes')]
      result = await nameGltfResourcesByHash(files)
    })

    it('should return the files as they are', () => {
      expect(result).toEqual(files)
    })
  })

  describe.each([
    ['a .gltf that is not JSON', 'a.gltf', Buffer.from('version https://git-lfs.github.com/spec/v1')],
    ['a .gltf that holds no object', 'a.gltf', Buffer.from('null')],
    ['an empty .glb', 'a.glb', Buffer.alloc(0)],
    ['a .glb without the magic', 'a.glb', Buffer.alloc(64)],
    [
      'a truncated .glb',
      'a.glb',
      glb({ animations: [{}], images: [{ uri: 'wing.png' }] }, Buffer.alloc(8)).subarray(0, 40)
    ]
  ])('when the scene holds %s', (_, path, content) => {
    beforeEach(async () => {
      files = [file(path, content), file('wing.png', 'wing bytes')]
      result = await nameGltfResourcesByHash(files)
    })

    it('should return the files as they are', () => {
      expect(result).toEqual(files)
    })
  })
})
