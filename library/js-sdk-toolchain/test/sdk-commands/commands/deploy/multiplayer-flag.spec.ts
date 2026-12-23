import { fork } from 'child_process'
import { EventEmitter } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DeploymentBuilder } from 'dcl-catalyst-client'
import { main as deploy } from '../../../../packages/@dcl/sdk-commands/src/commands/deploy'
import { getAddressAndSignature } from '../../../../packages/@dcl/sdk-commands/src/commands/deploy/utils'
import { initComponents } from '../../../../packages/@dcl/sdk-commands/src/components'

// Stop at the type checker and at the signature: the build and the entity are the real ones.
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), fork: jest.fn() }))
jest.mock('../../../../packages/@dcl/sdk-commands/src/commands/deploy/utils', () => ({
  ...jest.requireActual('../../../../packages/@dcl/sdk-commands/src/commands/deploy/utils'),
  getAddressAndSignature: jest.fn()
}))

const WORKSPACE = path.resolve(__dirname, '../../../..')

describe('when deploy builds a scene', () => {
  let directory: string
  let buildEntity: jest.SpyInstance

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-deploy-flag-'))
    fs.mkdirSync(path.join(directory, 'src'))
    fs.writeFileSync(path.join(directory, 'tsconfig.json'), '{}')
    fs.writeFileSync(path.join(directory, 'package.json'), '{"scripts":{"server-logs":"node logs.js"}}')
    fs.mkdirSync(path.join(directory, 'node_modules/@dcl'), { recursive: true })
    fs.symlinkSync(path.resolve(WORKSPACE, 'packages/@dcl/sdk'), path.join(directory, 'node_modules/@dcl/sdk'))
    jest.mocked(fork).mockImplementation(() => {
      const typeChecker = Object.assign(new EventEmitter(), { killed: true })
      setImmediate(() => typeChecker.emit('close', 0))
      return typeChecker as unknown as ReturnType<typeof fork>
    })
    jest.mocked(getAddressAndSignature).mockResolvedValue({})
    buildEntity = jest.spyOn(DeploymentBuilder, 'buildEntity')
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  async function deployScene(code: string, flag: boolean): Promise<unknown> {
    fs.writeFileSync(path.join(directory, 'src/index.ts'), code)
    fs.writeFileSync(
      path.join(directory, 'scene.json'),
      JSON.stringify({
        ecs7: true,
        runtimeVersion: '7',
        display: { title: 'scene' },
        main: 'bin/game.js',
        scene: { parcels: ['0,0'], base: '0,0' },
        authoritativeMultiplayer: flag
      })
    )
    const components = await initComponents()
    jest.spyOn(components.analytics, 'track').mockImplementation(() => {})
    jest.spyOn(components.logger, 'log').mockImplementation(() => {})
    jest.spyOn(components.logger, 'info').mockImplementation(() => {})
    await deploy({
      args: { _: [], '--dir': directory, '--programmatic': true, '--no-browser': true, '--skip-install': true },
      components
    } as unknown as Parameters<typeof deploy>[0])
    return buildEntity.mock.calls[0][0].metadata.authoritativeMultiplayer
  }

  it('should put the flag on the entity when the code syncs and scene.json had it off', async () => {
    const flag = await deployScene(
      `import { engine, Transform } from '@dcl/sdk/ecs'\nimport { syncEntity } from '@dcl/sdk/network'\nexport function main() {\n  syncEntity(engine.addEntity(), [Transform.componentId], 1)\n}`,
      false
    )
    expect(flag).toBe(true)
  })

  it('should leave the entity without a server when the code uses no network and scene.json had the flag on', async () => {
    const flag = await deployScene(`export function main() {\n  console.log('alone')\n}`, true)
    expect(flag).toBe(false)
  })
})
