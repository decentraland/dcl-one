import { mkdtempSync, rmSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { hashV1 } from '@dcl/hashing'
import { initComponents } from '../../../../packages/@dcl/sdk-commands/src/components'
import { main } from '../../../../packages/@dcl/sdk-commands/src/commands/deploy'
import * as utils from '../../../../packages/@dcl/sdk-commands/src/commands/deploy/utils'

describe('when deploying a scene whose clip names an image in a subfolder', () => {
  let scene: string
  let imageHash: string
  let signedFiles: { path: string; content: Buffer }[]

  beforeEach(async () => {
    scene = mkdtempSync(path.join(os.tmpdir(), 'deploy-'))
    imageHash = await hashV1(Buffer.from('body bytes'))
    await mkdir(path.join(scene, 'bin'))
    await mkdir(path.join(scene, 'emotes', 'textures'), { recursive: true })
    await writeFile(path.join(scene, 'package.json'), '{}')
    await writeFile(path.join(scene, 'bin', 'game.js'), '')
    await writeFile(
      path.join(scene, 'scene.json'),
      JSON.stringify({ ecs7: true, runtimeVersion: '7', main: 'bin/game.js', scene: { base: '0,0', parcels: ['0,0'] } })
    )
    await writeFile(
      path.join(scene, 'emotes', 'wave.gltf'),
      JSON.stringify({ animations: [{ name: 'wave' }], images: [{ uri: 'textures/body.png' }] })
    )
    await writeFile(path.join(scene, 'emotes', 'textures', 'body.png'), 'body bytes')
    const getAddressAndSignature = jest.spyOn(utils, 'getAddressAndSignature').mockResolvedValueOnce({})

    const components = await initComponents()
    await main({
      args: { '--dir': scene, '--skip-build': true, '--programmatic': true, '--no-browser': true } as any,
      components
    })
    signedFiles = getAddressAndSignature.mock.calls[0][4]
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(scene, { recursive: true, force: true })
  })

  it('should give the signing page the image under its hash name', () => {
    expect(signedFiles.map((file) => file.path)).toContain(`emotes/${imageHash}.png`)
  })

  it('should give the signing page the clip that is deployed', () => {
    const clip = signedFiles.find((file) => file.path === 'emotes/wave.gltf')
    expect(JSON.parse(clip!.content.toString()).images[0].uri).toBe(`${imageHash}.png`)
  })
})
