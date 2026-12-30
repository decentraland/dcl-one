import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { readFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import i18next from 'i18next'
import en from '../../../packages/@dcl/sdk-commands/src/locales/en.json'
import { generateInitializeScriptsModule } from '../../../packages/@dcl/sdk-commands/src/logic/bundle'
import { readLevels } from '../../../packages/@dcl/sdk-commands/src/logic/levels'

const SCRIPT = 'assets/scene/scripts/door.ts'

describe('readLevels', () => {
  let scene: string
  let warnings: string[]
  let components: any

  const write = (file: string, contents: unknown) => {
    const target = path.join(scene, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
  const toLevel = (name: string, ...list: { name: string; jsonSchema?: unknown; data?: object }[]) => ({
    format: 1,
    id: `id-${name}`,
    name,
    composite: { version: 1, components: list.map((component) => ({ data: {}, ...component })) }
  })

  beforeAll(() =>
    i18next.init({ lng: 'en', interpolation: { escapeValue: false }, resources: { en: { translation: en } } })
  )

  beforeEach(() => {
    scene = mkdtempSync(path.join(os.tmpdir(), 'levels-'))
    warnings = []
    const log = (...args: unknown[]) => void warnings.push(args.join(' '))
    components = { fs: { readFile }, logger: { log, warn: log, error: log, info: log, debug: log } }
  })

  afterEach(() => rmSync(scene, { recursive: true, force: true }))

  it('finds nothing in a scene without levels', async () => {
    expect(await readLevels(components, scene)).toEqual({
      index: { levels: [], components: [] },
      scripts: [],
      watchFiles: []
    })
  })

  it('lists the levels, the components they use and their scripts, each once', async () => {
    write(SCRIPT, '')
    const door = {
      name: 'asset-packs::Script',
      jsonSchema: { type: 'object' },
      data: { 513: { json: { value: [{ path: SCRIPT }] } } }
    }
    write('assets/levels/tower/level.json', toLevel('Tower', { name: 'core::Transform', jsonSchema: {} }, door))
    write(
      'assets/levels/cave/level.json',
      toLevel('Cave', { name: 'inspector::Nodes' }, { name: 'composite::root' }, door)
    )

    const { index, scripts, watchFiles } = await readLevels(components, scene)
    expect(index).toEqual({
      levels: [
        { id: 'id-Cave', name: 'Cave', path: 'assets/levels/cave/level.json' },
        { id: 'id-Tower', name: 'Tower', path: 'assets/levels/tower/level.json' }
      ],
      components: [{ name: 'asset-packs::Script', jsonSchema: { type: 'object' } }, { name: 'core::Transform' }]
    })
    expect(scripts).toEqual([SCRIPT])
    expect(watchFiles).toEqual(['cave', 'tower'].map((slug) => path.join(scene, 'assets/levels', slug, 'level.json')))
  })

  it('leaves out a level that can not be read, and says which', async () => {
    write('assets/levels/broken/level.json', '{')
    write('assets/levels/cave/level.json', toLevel('Cave'))
    const { index, watchFiles } = await readLevels(components, scene)
    expect(index.levels.map(({ name }) => name)).toEqual(['Cave'])
    // (it is watched all the same, as it can be mended)
    expect(watchFiles).toHaveLength(2)
    expect(warnings.join()).not.toBe('')
  })

  const withScripts = (...scripts: unknown[]) => ({
    name: 'asset-packs::Script',
    data: { 513: { json: { value: scripts } } }
  })

  it('leaves out all of a level with something wrong in it, like the Rust build', async () => {
    const door = withScripts({ path: SCRIPT })
    write(SCRIPT, '')
    const broken = toLevel('Broken', { name: 'my::Own' }, door)
    broken.composite.components.push({ data: {} } as any)
    write('assets/levels/broken/level.json', broken)
    write('assets/levels/nameless/level.json', { ...toLevel('Nameless', door), name: undefined })
    write('assets/levels/empty/level.json', { id: 'id-Empty', name: 'Empty' })
    const { index, scripts } = await readLevels(components, scene)
    expect(index).toEqual({ levels: [], components: [] })
    expect(scripts).toEqual([])
    for (const slug of ['broken', 'nameless', 'empty']) expect(warnings.join()).toContain(`assets/levels/${slug}`)
  })

  it('goes on without a script that has no path or no file, and tells of the file', async () => {
    write(SCRIPT, 'export class Door { start() {} }')
    const level = toLevel('Tower', withScripts({}, null, { path: 'src/gone.ts' }, { path: SCRIPT }))
    write('assets/levels/tower/level.json', level)
    write('assets/levels/cave/level.json', level)
    const levels = await readLevels(components, scene)
    expect(levels.index.levels).toHaveLength(2)
    expect(levels.scripts).toEqual([SCRIPT])
    expect(warnings.filter((warning) => warning.includes('src/gone.ts'))).toHaveLength(1)
    const { contents } = await generateInitializeScriptsModule(components, scene, { scripts: new Map() }, { levels })
    expect(contents).not.toContain('gone')
  })

  it('has each script under its own name, also when two paths look alike', async () => {
    const paths = ['src/a-b.ts', 'src/a_b.ts', 'src/a_b.tsx']
    for (const script of paths) write(script, '')
    write('assets/levels/tower/level.json', toLevel('Tower', withScripts(...paths.map((script) => ({ path: script })))))
    const levels = await readLevels(components, scene)
    const { contents } = await generateInitializeScriptsModule(
      components,
      scene,
      { scripts: new Map([[paths[1], []]]) },
      { levels }
    )
    const nameOf = (script: string) => {
      const [, name] = contents.match(new RegExp(`import \\* as (\\w+) from "./${script}"`))!
      expect(contents).toContain(`${JSON.stringify(script)}: ${name}`)
      return name
    }
    expect(new Set(paths.map(nameOf)).size).toBe(3)
  })

  it('has a scene bundle the scripts that only its levels use, and start none of them', async () => {
    write(SCRIPT, 'export class Door { start() {} }')
    write(
      'assets/levels/tower/level.json',
      toLevel('Tower', { name: 'asset-packs::Script', data: { 513: { json: { value: [{ path: SCRIPT }] } } } })
    )
    const levels = await readLevels(components, scene)
    const { contents, watchFiles } = await generateInitializeScriptsModule(
      components,
      scene,
      { scripts: new Map() },
      { editorScene: true, levels }
    )
    expect(contents).toContain("from '@dcl/sdk/levels/start'")
    expect(contents).toContain(`${JSON.stringify(SCRIPT)}: `)
    expect(contents).toContain('"name":"Tower"')
    expect(watchFiles).toContain(path.join(scene, 'assets/levels/tower/level.json'))
  })

  it('says nothing of levels in a scene that has none', async () => {
    const { contents } = await generateInitializeScriptsModule(
      components,
      scene,
      { scripts: new Map() },
      { editorScene: true }
    )
    expect(contents).not.toContain('levels')
  })
})
