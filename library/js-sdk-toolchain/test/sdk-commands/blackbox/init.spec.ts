import { spawn } from 'child_process'
import { readFileSync, rmSync, symlinkSync } from 'fs'
import path from 'path'
import { initComponents } from '../../../packages/@dcl/sdk-commands/src/components'
import { createProcessSpawnerComponent } from '../../../packages/@dcl/sdk-commands/src/logic/exec'
import { runSdkCommand } from '../../../packages/@dcl/sdk-commands/src/run-command'
import { createInitDiagnostics, getInitSceneDirectory } from './init-diagnostics'

// The template and the @dcl/sdk it installs come from the network at their latest release, and the
// tsconfig of a registry @dcl/sdk made before TypeScript 7 does not pass this tree's type checker. The
// scene is built with this tree's packages instead, linked over the installed ones, so the build stops
// (and this test fails) when init leaves a tsconfig setting that TypeScript 7 rejects.
const TREE_PACKAGES = ['sdk', 'sdk-commands', 'ecs', 'react-ecs', 'js-runtime']

describe('blackbox: init', () => {
  let diagnostics: ReturnType<typeof createInitDiagnostics>

  afterEach(() => diagnostics?.reportPending())

  test('init command', async () => {
    diagnostics = createInitDiagnostics((receipt: string) => process.stderr.write(`[sdk-init] ${receipt}\n`))
    const components = await diagnostics.step('components', initComponents)
    components.fetch = diagnostics.wrapFetch(components.fetch)
    components.fs = diagnostics.wrapFs(components.fs)
    const spawner = createProcessSpawnerComponent(diagnostics.wrapSpawn(spawn))
    components.spawner = {
      exec: (...args) => diagnostics.step('dependency-install', () => spawner.exec(...args))
    }

    const sceneDirectory = getInitSceneDirectory(process.env.SDK_INIT_FIXTURE)
    await diagnostics.step('fixture', async () => {
      rmSync(sceneDirectory, { recursive: true, force: true })
      await components.fs.mkdir(sceneDirectory, { recursive: true })
    })

    await diagnostics.step('init', () => runSdkCommand(components, 'init', [`--dir=${sceneDirectory}`]))

    for (const name of TREE_PACKAGES) {
      const installed = path.join(sceneDirectory, 'node_modules', '@dcl', name)
      rmSync(installed, { recursive: true, force: true })
      symlinkSync(path.resolve('packages', '@dcl', name), installed, 'dir')
    }
    const tsconfig = readFileSync(path.join(sceneDirectory, 'tsconfig.json'), 'utf-8')

    // the scene's own sdk-commands, now this tree's build, in a process of its own: the module resolver
    // of this one remembers that the scene had no node_modules when init read its tsconfig
    await diagnostics.step('build', () =>
      createProcessSpawnerComponent(spawn).exec(sceneDirectory, process.execPath, [
        'node_modules/.bin/sdk-commands',
        'build',
        '--skip-install',
        '--customEntryPoint'
      ])
    )
    // the build leaves the scene's tsconfig as init wrote it
    expect(readFileSync(path.join(sceneDirectory, 'tsconfig.json'), 'utf-8')).toBe(tsconfig)
  }, 180000) // The budget covers both commands, including dependency installation.
})
