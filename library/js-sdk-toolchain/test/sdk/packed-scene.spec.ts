import { execSync, spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import { PNPM } from '../../scripts/helpers'

/**
 * A scene compiles against the files that @dcl/sdk publishes. The types of the `~system/*` modules are in
 * @dcl/js-runtime, and a scene whose tsconfig does not list it in "types" gets it only through the
 * `/// <reference types="@dcl/js-runtime" />` of the declarations of @dcl/sdk. The compiler writes that line
 * only where the source asks to keep it, so this test builds a scene against the two packages as `pnpm pack`
 * makes them, with this tree's sdk-commands. The scene reaches those declarations as scenes do: it imports
 * `@dcl/sdk/network`.
 */
describe('a scene built against the packed @dcl/sdk and @dcl/js-runtime', () => {
  const packages = path.resolve(__dirname, '../../packages/@dcl')
  let scene: string

  function write(file: string, content: object | string) {
    const target = path.join(scene, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }

  beforeAll(() => {
    scene = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'packed-scene-')))
    for (const name of ['sdk', 'js-runtime']) {
      const tarballs = path.join(scene, '.tarballs', name)
      const installed = path.join(scene, 'node_modules', '@dcl', name)
      mkdirSync(tarballs, { recursive: true })
      mkdirSync(installed, { recursive: true })
      execSync(`${PNPM} pack --pack-destination "${tarballs}"`, { cwd: path.join(packages, name), stdio: 'pipe' })
      const [tarball] = readdirSync(tarballs)
      execSync(`tar -xzf "${path.join(tarballs, tarball)}" --strip-components=1 -C "${installed}"`, { stdio: 'pipe' })
    }
    // what the packed @dcl/sdk depends on comes from this workspace, as an install would bring it
    const { dependencies } = JSON.parse(readFileSync(path.join(packages, 'sdk', 'package.json'), 'utf-8'))
    for (const name of Object.keys(dependencies).filter((each) => each !== '@dcl/js-runtime')) {
      const installed = path.join(scene, 'node_modules', name)
      mkdirSync(path.dirname(installed), { recursive: true })
      const manifest = require.resolve(`${name}/package.json`, { paths: [path.join(packages, 'sdk')] })
      symlinkSync(realpathSync(path.dirname(manifest)), installed, 'dir')
    }
    write('package.json', { name: 'packed-scene', version: '1.0.0', private: true })
    write('scene.json', {
      ecs7: true,
      runtimeVersion: '7',
      main: 'bin/index.js',
      display: { title: 'packed-scene' },
      scene: { base: '0,0', parcels: ['0,0'] }
    })
    // the tsconfig of a scene that does not extend the file of @dcl/sdk, and names only @dcl/sdk in "types"
    write('tsconfig.json', {
      compilerOptions: {
        target: 'ES2020',
        module: 'ES2020',
        moduleResolution: 'bundler',
        lib: ['ES2020'],
        strict: true,
        skipLibCheck: true,
        types: ['@dcl/sdk']
      },
      include: ['src/**/*']
    })
    write(
      'src/index.ts',
      [
        "import { engine } from '@dcl/sdk/ecs'",
        "import { syncEntity } from '@dcl/sdk/network'",
        "import { crdtGetState } from '~system/EngineApi'",
        "import type { GetUserDataResponse } from '~system/UserIdentity'",
        '',
        'export async function main() {',
        '  const state = await crdtGetState({ data: new Uint8Array() })',
        '  const user: GetUserDataResponse = {}',
        '  syncEntity(engine.addEntity(), [])',
        '  console.log(state.hasEntities, user.data?.userId)',
        '}',
        ''
      ].join('\n')
    )
  }, 120000)

  afterAll(() => rmSync(scene, { recursive: true, force: true }))

  it('keeps the reference to @dcl/js-runtime in the declarations that name ~system types', () => {
    for (const file of [
      'network/utils.d.ts',
      'network/message-bus-sync.d.ts',
      'explorer-ui/index.d.ts',
      'testing/types.d.ts',
      'internal/transports/rendererTransport.d.ts'
    ]) {
      const declarations = readFileSync(path.join(scene, 'node_modules', '@dcl', 'sdk', file), 'utf-8')
      expect([file, declarations.includes('/// <reference types="@dcl/js-runtime"')]).toEqual([file, true])
    }
  })

  it('builds a scene that imports a ~system module', () => {
    const command = path.join(packages, 'sdk-commands', 'dist', 'index.js')
    const result = spawnSync(process.execPath, [command, 'build', '--skip-install'], { cwd: scene, encoding: 'utf-8' })
    const output = `${result.stdout}${result.stderr}`
    expect(output).not.toContain('error TS')
    expect([result.status, output]).toEqual([0, expect.stringContaining('Type checking completed without errors')])
    expect(readFileSync(path.join(scene, 'bin', 'index.js'), 'utf-8')).toContain('~system/EngineApi')
  }, 120000)
})
