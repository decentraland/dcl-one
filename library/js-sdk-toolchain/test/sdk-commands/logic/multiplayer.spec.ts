import { fork } from 'child_process'
import { EventEmitter } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { stripVTControlCharacters } from 'util'
import { createFsComponent } from '../../../packages/@dcl/sdk-commands/src/components/fs'
import type { BundleComponents, CompileOptions } from '../../../packages/@dcl/sdk-commands/src/logic/bundle'
import { bundleProject } from '../../../packages/@dcl/sdk-commands/src/logic/bundle'
import { detectMultiplayerUsage } from '../../../packages/@dcl/sdk-commands/src/logic/multiplayer'

// Stop at the type checker: these tests bundle real scenes with the real SDK and asset-packs.
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), fork: jest.fn() }))

const WORKSPACE = path.resolve(__dirname, '../../..')

type SceneJson = Parameters<typeof bundleProject>[2] & { authoritativeMultiplayer?: boolean }

const PLAIN = `
import { engine, Transform } from '@dcl/sdk/ecs'
export function main() {
  Transform.create(engine.addEntity())
}
`
const SYNC_ENTITY = `
import { engine, Transform } from '@dcl/sdk/ecs'
import { syncEntity } from '@dcl/sdk/network'
export function main() {
  syncEntity(engine.addEntity(), [Transform.componentId], 1)
}
`
const MESSAGE_BUS = `
import { MessageBus } from '@dcl/sdk/message-bus'
const bus = new MessageBus()
export function main() {
  bus.emit('hello', {})
}
`

const MAP = { type: 'object', properties: {}, serializationType: 'map' }
const ACTIONS = { name: 'asset-packs::Actions', jsonSchema: MAP, data: { '512': { json: {} } } }
const SYNC_COMPONENTS_SCHEMA = {
  type: 'object',
  properties: {
    componentIds: {
      type: 'array',
      items: { type: 'integer', serializationType: 'int64' },
      serializationType: 'array'
    }
  },
  serializationType: 'map'
}

const SPAWN_SCHEMA = {
  type: 'object',
  properties: {
    value: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', serializationType: 'utf8-string' },
          jsonPayload: { type: 'string', serializationType: 'utf8-string' }
        },
        serializationType: 'map'
      },
      serializationType: 'array'
    }
  },
  serializationType: 'map'
}

const SYNCED = {
  name: 'core-schema::Sync-Components',
  jsonSchema: SYNC_COMPONENTS_SCHEMA,
  data: { '512': { json: { componentIds: [1043] } } }
}
const spawns = (src: string) => ({
  name: 'asset-packs::Actions-v1',
  jsonSchema: SPAWN_SCHEMA,
  data: { '513': { json: { value: [{ type: 'spawn_entity', jsonPayload: JSON.stringify({ src }) }] } } }
})

describe('when a scene is built', () => {
  let directory: string
  let sceneFile: string
  let components: BundleComponents
  let options: CompileOptions
  let sceneJson: SceneJson
  let reported: boolean[]

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-multiplayer-'))
    sceneFile = path.join(directory, 'scene.json')
    fs.mkdirSync(path.join(directory, 'src'))
    fs.writeFileSync(path.join(directory, 'tsconfig.json'), '{}')
    fs.writeFileSync(path.join(directory, 'package.json'), '{"scripts":{"server-logs":"node logs.js"}}')
    // the workspace keeps its packages out of the root node_modules, so the scene links the SDK itself
    fs.mkdirSync(path.join(directory, 'node_modules/@dcl'), { recursive: true })
    fs.symlinkSync(path.resolve(WORKSPACE, 'packages/@dcl/sdk'), path.join(directory, 'node_modules/@dcl/sdk'))
    components = {
      fs: createFsComponent(),
      logger: { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
    }
    reported = []
    options = {
      workingDirectory: directory,
      production: false,
      watch: false,
      emitDeclaration: false,
      ignoreComposite: false,
      customEntryPoint: false,
      onMultiplayerServer: (needed) => reported.push(needed)
    }
    jest.mocked(fork).mockImplementation(() => {
      const typeChecker = Object.assign(new EventEmitter(), { killed: true })
      setImmediate(() => typeChecker.emit('close', 0))
      return typeChecker as unknown as ReturnType<typeof fork>
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  function givenScene(code: string, flag?: boolean, composite?: object[]): string {
    fs.writeFileSync(path.join(directory, 'src/index.ts'), code)
    sceneJson = { main: 'bin/game.js', runtimeVersion: '7', display: { title: 'scene' } } as unknown as SceneJson
    if (flag !== undefined) sceneJson.authoritativeMultiplayer = flag
    const written = JSON.stringify(sceneJson, null, 2) + '\n'
    fs.writeFileSync(sceneFile, written)
    if (composite) {
      // an editor scene has asset-packs and what it imports installed, as the SDK is above
      const assetPacks = path.resolve(WORKSPACE, 'node_modules/@dcl/asset-packs')
      fs.cpSync(assetPacks, path.join(directory, 'node_modules/@dcl/asset-packs'), {
        recursive: true,
        filter: (source) => /^($|package\.json$|dist($|[\\/](?!bin)))/.test(path.relative(assetPacks, source))
      })
      for (const dependency of ['packages/@dcl/react-ecs', 'node_modules/@dcl/ecs-math']) {
        fs.symlinkSync(
          path.resolve(WORKSPACE, dependency),
          path.join(directory, 'node_modules/@dcl', path.basename(dependency))
        )
      }
      fs.mkdirSync(path.join(directory, 'assets/scene'), { recursive: true })
      fs.writeFileSync(
        path.join(directory, 'assets/scene/main.composite'),
        JSON.stringify({ version: 1, components: composite })
      )
    }
    return written
  }

  const sceneFileFlag = () => JSON.parse(fs.readFileSync(sceneFile, 'utf8')).authoritativeMultiplayer
  const logged = () => jest.mocked(components.logger.log).mock.calls.map(([line]) => stripVTControlCharacters(line))

  describe.each([
    ['calls syncEntity', SYNC_ENTITY, 'src/index.ts → @dcl/sdk/network'],
    [
      'asks whether it runs on the server',
      `import { isServer } from '@dcl/sdk/network'\nexport function main() {\n  if (isServer()) console.log('server')\n}`,
      'src/index.ts → @dcl/sdk/network'
    ],
    [
      'stores data on the server',
      `import { Storage } from '@dcl/sdk/server'\nexport function main() {\n  void Storage.get('visits')\n}`,
      'src/index.ts → @dcl/sdk/server'
    ],
    [
      'asks the runtime whether it runs on the server',
      `import { isServer } from '~system/EngineApi'\nexport function main() {\n  void isServer({}).then(console.log)\n}`,
      'src/index.ts → isServer'
    ]
  ])('and its code %s', (_, code, reason) => {
    describe.each([false, undefined])('and scene.json has the flag as %s', (flag) => {
      beforeEach(async () => {
        givenScene(code, flag)
        await bundleProject(components, options, sceneJson)
      })

      it('should turn the flag on, in scene.json and in the scene it was given', () => {
        expect(sceneFileFlag()).toBe(true)
        expect(sceneJson.authoritativeMultiplayer).toBe(true)
        expect(reported).toEqual([true])
      })

      it('should say what needs the server', () => {
        expect(logged()).toContain(`Multiplayer server: needed (${reason})`)
      })
    })
  })

  describe.each([
    ['uses no network code', PLAIN],
    ['imports syncEntity and never calls it', `import { syncEntity } from '@dcl/sdk/network'\n${PLAIN}`],
    ['sends its messages through MessageBus, from player to player', MESSAGE_BUS],
    [
      'uses another part of the engine API',
      `import { subscribe } from '~system/EngineApi'\nexport function main() {\n  void subscribe({ eventId: 'comms' })\n}`
    ],
    [
      'only reads the players in the scene',
      `import { onEnterScene } from '@dcl/sdk/players'\nexport function main() {\n  onEnterScene((player) => console.log(player.userId))\n}`
    ]
  ])('and its code %s', (_, code) => {
    describe('and scene.json has the flag on', () => {
      beforeEach(async () => {
        givenScene(code, true)
        await bundleProject(components, options, sceneJson)
      })

      it('should take the flag out of scene.json and keep the rest as it was', () => {
        expect(fs.readFileSync(sceneFile, 'utf8')).toBe(
          JSON.stringify({ main: 'bin/game.js', runtimeVersion: '7', display: { title: 'scene' } }, null, 2) + '\n'
        )
        expect(sceneJson.authoritativeMultiplayer).toBe(false)
        expect(reported).toEqual([false])
        expect(logged()).toContain('Multiplayer server: not needed')
      })
    })

    describe.each([false, undefined])('and scene.json has the flag as %s', (flag) => {
      it('should leave scene.json byte for byte', async () => {
        const written = givenScene(code, flag)
        await bundleProject(components, options, sceneJson)
        expect(fs.readFileSync(sceneFile, 'utf8')).toBe(written)
        expect(reported).toEqual([false])
      })
    })
  })

  describe.each([
    ['its code sends its messages through MessageBus', MESSAGE_BUS, undefined, true],
    ['its code calls syncEntity', SYNC_ENTITY, undefined, false],
    ['only the asset packs of an editor scene use MessageBus', PLAIN, [ACTIONS], false]
  ])('and %s', (_, code, composite, deprecated) => {
    it(`should ${deprecated ? 'warn' : 'not warn'} that MessageBus is deprecated`, async () => {
      givenScene(code, undefined, composite)
      await bundleProject(components, options, sceneJson)
      expect(logged().some((line) => line.includes('MessageBus is deprecated'))).toBe(deprecated)
    })
  })

  describe('and it uses a library that has network helpers', () => {
    beforeEach(() => {
      const library = path.join(directory, 'node_modules/helpers')
      fs.mkdirSync(library)
      fs.writeFileSync(path.join(library, 'package.json'), '{"name":"helpers","main":"index.js","sideEffects":false}')
      fs.writeFileSync(
        path.join(library, 'index.js'),
        `export { syncAll } from './net.js'\nexport const double = (n) => n * 2`
      )
      fs.writeFileSync(
        path.join(library, 'net.js'),
        `import { syncEntity } from '@dcl/sdk/network'\nexport const syncAll = (entity) => syncEntity(entity, [], 1)`
      )
    })

    it('should take the flag out when the scene leaves those helpers out of its bundle', async () => {
      givenScene(`import { double } from 'helpers'\nexport function main() {\n  console.log(double(2))\n}`, true)
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBeUndefined()
      expect(logged()).toContain('Multiplayer server: not needed')
    })

    it('should turn the flag on when the scene calls the one that syncs', async () => {
      givenScene(`import { syncAll } from 'helpers'\nexport function main() {\n  syncAll(512)\n}`, false)
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBe(true)
      expect(logged()).toContain('Multiplayer server: needed (helpers/net.js → @dcl/sdk/network)')
    })
  })

  describe('and it re-exports a file that syncs, without using it', () => {
    beforeEach(async () => {
      givenScene(`import { double } from './helpers'\nexport function main() {\n  console.log(double(2))\n}`, false)
      fs.writeFileSync(
        path.join(directory, 'src/helpers.ts'),
        `export * from './net'\nexport const double = (n: number) => n * 2`
      )
      fs.writeFileSync(
        path.join(directory, 'src/net.ts'),
        `import { syncEntity } from '@dcl/sdk/network'\nexport const syncAll = (entity: number) => syncEntity(entity as never, [], 1)`
      )
      await bundleProject(components, options, sceneJson)
    })

    it('should turn the flag on, because the bundle still loads the network code', () => {
      expect(fs.readFileSync(path.join(directory, 'bin/game.js'), 'utf8')).toContain('REQ_CRDT_STATE')
      expect(sceneFileFlag()).toBe(true)
    })

    it('should name the file that imports it', () => {
      expect(logged()).toContain('Multiplayer server: needed (src/net.ts → @dcl/sdk/network)')
    })
  })

  describe('and it is built for production', () => {
    beforeEach(() => {
      options.production = true
    })

    it('should find the network code in a minified bundle', async () => {
      givenScene(SYNC_ENTITY, false)
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBe(true)
    })

    it('should find none in the minified bundle of a scene that uses none', async () => {
      givenScene(PLAIN, true)
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBeUndefined()
    })
  })

  describe('and it is an editor scene', () => {
    describe.each([
      ['no synced entity', [ACTIONS]],
      [
        'a synced component that no entity has any more',
        [ACTIONS, { name: 'core-schema::Sync-Components', jsonSchema: SYNC_COMPONENTS_SCHEMA, data: {} }]
      ]
    ])('with %s', (_, composite) => {
      it('should take the flag out', async () => {
        givenScene(PLAIN, true, composite)
        await bundleProject(components, options, sceneJson)
        expect(sceneFileFlag()).toBeUndefined()
        expect(reported).toEqual([false])
      })
    })

    describe.each([
      ['a synced entity', SYNCED],
      ['the Admin Toolkit', { name: 'asset-packs::AdminTools', jsonSchema: MAP, data: { '512': { json: {} } } }],
      [
        'a later version of the Admin Toolkit',
        { name: 'asset-packs::AdminTools-v1', jsonSchema: MAP, data: { '512': { json: {} } } }
      ],
      [
        'an action that spawns a composite it does not name',
        {
          name: 'asset-packs::Actions-v1',
          jsonSchema: SPAWN_SCHEMA,
          data: { '513': { json: { value: [{ type: 'spawn_entity', jsonPayload: '{}' }] } } }
        }
      ],
      ['an action that spawns a composite the scene does not have', spawns('assets/missing/composite.json')],
      ['an action that spawns a composite of another drive', spawns('C:\\items\\enemy.composite')],
      ['an action that spawns a composite of a network share', spawns('\\\\host\\share\\enemy.composite')]
    ])('with %s', (_, component) => {
      beforeEach(async () => {
        givenScene(PLAIN, false, [ACTIONS, component])
        await bundleProject(components, options, sceneJson)
      })

      it('should turn the flag on', () => {
        expect(sceneFileFlag()).toBe(true)
        expect(reported).toEqual([true])
      })

      it('should point at the composite', () => {
        expect(logged()).toContain(
          'Multiplayer server: needed (synced entities or Admin Toolkit in the composites of the scene → @dcl/sdk/network)'
        )
      })
    })
  })

  describe('and it is an editor scene that only its code syncs', () => {
    // a clone gets a network identity of its own only when asset-packs has `syncEntity`
    const assetPacksHelpers = () =>
      /initAssetPacks\w*\([^,]+, \{([^}]*)\}/.exec(
        fs.readFileSync(path.join(directory, 'bin/game.js'), 'utf8').split('function _initializeAssetPacks')[1]
      )![1]

    beforeEach(async () => {
      givenScene(SYNC_ENTITY, false, [ACTIONS])
      await bundleProject(components, options, sceneJson)
    })

    it('should give syncEntity to asset-packs', () => {
      expect(assetPacksHelpers()).toContain('syncEntity')
    })

    it('should turn the flag on and name the code', () => {
      expect(sceneFileFlag()).toBe(true)
      expect(reported).toEqual([true])
      expect(logged()).toContain('Multiplayer server: needed (src/index.ts → @dcl/sdk/network)')
    })

    it('should take both out once the code stops syncing', async () => {
      fs.writeFileSync(path.join(directory, 'src/index.ts'), PLAIN)
      await bundleProject(components, options, sceneJson)
      expect(assetPacksHelpers()).not.toContain('syncEntity')
      expect(sceneFileFlag()).toBeUndefined()
    })
  })

  describe('and its main.composite cannot be read', () => {
    const givenHalfWritten = (code: string, flag: boolean) => {
      const written = givenScene(code, flag, [ACTIONS, SYNCED])
      fs.writeFileSync(path.join(directory, 'assets/scene/main.composite'), '{"version":1,"compo')
      return written
    }

    it('should not take the flag out, because the composite may hold synced entities', async () => {
      const written = givenHalfWritten(PLAIN, true)
      await bundleProject(components, options, sceneJson)
      expect(fs.readFileSync(sceneFile, 'utf8')).toBe(written)
      expect(sceneJson.authoritativeMultiplayer).toBe(true)
      expect(reported).toEqual([])
    })

    it('should still turn the flag on for the network code of the scene', async () => {
      givenHalfWritten(SYNC_ENTITY, false)
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBe(true)
    })
  })

  const givenComposite = (file: string, components: object[]) => {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true })
    fs.writeFileSync(path.join(directory, file), JSON.stringify({ version: 1, components }))
  }

  describe('and it is an editor scene with a second composite', () => {
    it('should turn the flag on when that one holds a synced entity', async () => {
      givenScene(PLAIN, false, [ACTIONS])
      givenComposite('assets/scene/door.composite', [SYNCED])
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBe(true)
      expect(fs.readFileSync(path.join(directory, 'bin/game.js'), 'utf8')).toContain('REQ_CRDT_STATE')
    })

    it('should turn the flag on when an action of that one spawns a synced entity', async () => {
      givenScene(PLAIN, false, [ACTIONS])
      givenComposite('assets/doors/door.composite', [spawns('{assetPath}/composite.json')])
      givenComposite('assets/doors/composite.json', [SYNCED])
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBe(true)
    })

    it('should take the flag out when that one holds none', async () => {
      givenScene(PLAIN, true, [ACTIONS])
      givenComposite('assets/scene/door.composite', [ACTIONS])
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBeUndefined()
    })

    it('should leave the flag as it is when that one cannot be read', async () => {
      const written = givenScene(PLAIN, true, [ACTIONS])
      fs.writeFileSync(path.join(directory, 'assets/scene/door.composite'), '{"version":1,"compo')
      await bundleProject(components, options, sceneJson)
      expect(fs.readFileSync(sceneFile, 'utf8')).toBe(written)
      expect(reported).toEqual([])
    })
  })

  describe('and an action of an editor scene spawns a composite', () => {
    it('should read again a composite that the editor is still writing', async () => {
      givenScene(PLAIN, true, [ACTIONS, spawns('assets/enemy/composite.json')])
      givenComposite('assets/enemy/composite.json', [ACTIONS])
      const { readFile } = components.fs
      let halfWritten = true
      components.fs.readFile = (async (file: any, ...rest: any[]) => {
        if (halfWritten && String(file).endsWith('composite.json')) {
          halfWritten = false
          return Buffer.from('{"version":1,"compo')
        }
        return (readFile as any)(file, ...rest)
      }) as typeof readFile
      await bundleProject(components, options, sceneJson)
      expect(halfWritten).toBe(false)
      expect(sceneFileFlag()).toBeUndefined()
    })

    it('should turn the flag on when the composite holds a synced entity', async () => {
      givenScene(PLAIN, false, [ACTIONS, spawns('assets/enemy/enemy.composite')])
      givenComposite('assets/enemy/enemy.composite', [SYNCED])
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBe(true)
    })

    it('should take the flag out when the composite holds none', async () => {
      givenScene(PLAIN, true, [ACTIONS, spawns('assets/enemy/enemy.composite')])
      givenComposite('assets/enemy/enemy.composite', [ACTIONS])
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBeUndefined()
    })

    it('should take the flag out when the composite spawns another, beside it, that holds none either', async () => {
      givenScene(PLAIN, true, [ACTIONS, spawns('assets/enemy/enemy.composite')])
      givenComposite('assets/enemy/enemy.composite', [spawns('{assetPath}/bullet.composite')])
      givenComposite('assets/enemy/bullet.composite', [ACTIONS])
      await bundleProject(components, options, sceneJson)
      expect(sceneFileFlag()).toBeUndefined()
    })
  })

  describe('and scene.json is written without a newline at its end', () => {
    it('should not add one when it takes the flag out', async () => {
      givenScene(PLAIN)
      fs.writeFileSync(sceneFile, '{"main":"bin/game.js","authoritativeMultiplayer":true}')
      await bundleProject(components, options, sceneJson)
      expect(fs.readFileSync(sceneFile, 'utf8')).toBe(JSON.stringify({ main: 'bin/game.js' }, null, 2))
    })
  })

  describe('and it is built without its composite', () => {
    it('should not take the flag out, because the bundle lacks the scripts of the composite', async () => {
      const written = givenScene(PLAIN, true)
      await bundleProject(components, { ...options, ignoreComposite: true }, sceneJson)
      expect(fs.readFileSync(sceneFile, 'utf8')).toBe(written)
      expect(reported).toEqual([])
    })

    it('should still turn the flag on for network code that the bundle does hold', async () => {
      givenScene(SYNC_ENTITY, false)
      await bundleProject(components, { ...options, ignoreComposite: true }, sceneJson)
      expect(sceneFileFlag()).toBe(true)
      expect(reported).toEqual([true])
    })
  })

  describe('and the build fails', () => {
    it('should leave scene.json as it was and report nothing', async () => {
      const written = givenScene('export function main() {', true)
      await expect(bundleProject(components, options, sceneJson)).rejects.toMatchObject({
        name: 'BUNDLE_REBUILD_FAILED'
      })
      expect(fs.readFileSync(sceneFile, 'utf8')).toBe(written)
      expect(reported).toEqual([])
    })
  })

  describe('and only a single file is built', () => {
    it('should leave scene.json as it was', async () => {
      const written = givenScene(PLAIN, true)
      await bundleProject(components, { ...options, single: 'src/index.ts' }, sceneJson)
      expect(fs.readFileSync(sceneFile, 'utf8')).toBe(written)
      expect(reported).toEqual([])
    })
  })

  describe('and scene.json cannot be read', () => {
    beforeEach(async () => {
      givenScene(SYNC_ENTITY, false)
      fs.writeFileSync(sceneFile, '{ not json')
      await bundleProject(components, options, sceneJson)
    })

    it('should still report what the bundle needs', () => {
      expect(reported).toEqual([true])
    })

    it('should warn that scene.json was not updated', () => {
      expect(logged()).toEqual(
        expect.arrayContaining([expect.stringContaining('Could not update authoritativeMultiplayer in scene.json')])
      )
    })
  })
})

// esbuild lists a module with no bytes when the bundle holds none of its code; real bundles of the SDK never do that
// to the network code, so the build report is written by hand.
describe('when the build report lists the network code and none of it is in the bundle', () => {
  it('should not count it', () => {
    const network = 'node_modules/@dcl/sdk/network/index.js'
    const report = {
      inputs: {
        'src/index.js': { bytes: 10, imports: [{ path: network, kind: 'import-statement' as const, external: false }] },
        [network]: { bytes: 10, imports: [] }
      },
      outputs: {
        'bin/game.js': {
          bytes: 10,
          inputs: { 'src/index.js': { bytesInOutput: 10 }, [network]: { bytesInOutput: 0 } },
          imports: [],
          exports: []
        }
      }
    }
    expect(detectMultiplayerUsage(report, { workingDirectory: '/scene', sdk: '/scene/node_modules/@dcl/sdk' })).toEqual(
      { server: false, reasons: [], messageBus: false }
    )
  })
})
