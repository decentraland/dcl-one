import { mkdtempSync, rmSync } from 'fs'
import { mkdir, readFile, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { hashV1 } from '@dcl/hashing'
import type { Entity } from '@dcl/schemas'
import { initComponents } from '../../../../packages/@dcl/sdk-commands/src/components'
import { prepareSceneFiles } from '../../../../packages/@dcl/sdk-commands/src/commands/export-static'

describe('prepareSceneFiles', () => {
  let directory: string
  let output: string

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'export-static-'))
    output = path.join(directory, 'output')
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  describe('when a clip of the scene names an image in a subfolder', () => {
    let content: Record<string, string>
    let imageHash: string

    beforeEach(async () => {
      const scene = path.join(directory, 'scene')
      await mkdir(path.join(scene, 'emotes', 'textures'), { recursive: true })
      await mkdir(output)
      await writeFile(
        path.join(scene, 'emotes', 'wave.gltf'),
        JSON.stringify({ animations: [{ name: 'wave' }], images: [{ uri: 'textures/body.png' }] })
      )
      await writeFile(path.join(scene, 'emotes', 'textures', 'body.png'), 'body bytes')
      imageHash = await hashV1(Buffer.from('body bytes'))

      const components = await initComponents()
      const { entityId } = await prepareSceneFiles(
        { args: {} as any, components },
        { kind: 'scene', workingDirectory: scene, scene: { scene: { base: '0,0', parcels: ['0,0'] } } as any },
        output
      )
      const entity: Entity = JSON.parse(await readFile(path.join(output, entityId), 'utf8'))
      content = Object.fromEntries(entity.content.map(({ file, hash }) => [file, hash]))
    })

    it('should map the image under its own path and under its hash beside the clip', () => {
      expect(content).toEqual({
        'emotes/wave.gltf': expect.any(String),
        'emotes/textures/body.png': imageHash,
        [`emotes/${imageHash}.png`]: imageHash
      })
    })

    it('should write the rewritten clip under the hash of its new bytes', async () => {
      const clip = await readFile(path.join(output, content['emotes/wave.gltf']))
      expect([await hashV1(clip), JSON.parse(clip.toString()).images[0].uri]).toEqual([
        content['emotes/wave.gltf'],
        `${imageHash}.png`
      ])
    })
  })
})
