import esbuild from 'esbuild'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import { BUNDLE_SOURCES, bundleWatchIgnored, rebuildToDisk } from '../../../packages/@dcl/sdk-commands/src/logic/bundle'

describe('rebuildToDisk', () => {
  let directory: string
  let source: string
  let bundle: string
  let context: esbuild.BuildContext<{ write: false; metafile: true }>

  beforeEach(async () => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'rebuild-to-disk-'))
    source = path.join(directory, 'index.ts')
    bundle = path.join(directory, 'bin', 'index.js')
    writeFileSync(source, 'export const scene = "first"\n')
    context = await esbuild.context({
      entryPoints: [source],
      bundle: true,
      format: 'cjs',
      outfile: bundle,
      write: false,
      metafile: true,
      logLevel: 'silent'
    })
  })

  afterEach(async () => {
    await context.dispose()
    rmSync(directory, { recursive: true, force: true })
  })

  it('writes the bundle of a build that passes, and makes its folder', async () => {
    expect(existsSync(bundle)).toBe(false)
    await rebuildToDisk(context)
    expect(readFileSync(bundle, 'utf8')).toContain('"first"')
  })

  it('leaves a bundle that did not change, with its date', async () => {
    await rebuildToDisk(context)
    const past = new Date(2000, 0, 1)
    utimesSync(bundle, past, past)
    await rebuildToDisk(context)
    expect(statSync(bundle).mtime).toEqual(past)
  })

  it('keeps the bundle of the last build that passed when a rebuild fails', async () => {
    await rebuildToDisk(context)
    const lastGoodBundle = readFileSync(bundle, 'utf8')

    writeFileSync(source, 'export const scene = \n')
    await expect(rebuildToDisk(context)).rejects.toThrow('Build failed')
    expect(readFileSync(bundle, 'utf8')).toBe(lastGoodBundle)

    writeFileSync(source, 'export const scene = "second"\n')
    await rebuildToDisk(context)
    expect(readFileSync(bundle, 'utf8')).toContain('"second"')
  })
})

describe('BUNDLE_SOURCES', () => {
  it.each([
    'src/index.ts',
    'assets/scene/main.composite',
    'assets/custom/enemy/composite.json',
    'assets\\enemy\\composite.json'
  ])('rebuilds for %s', (file) => {
    expect(BUNDLE_SOURCES.test(file)).toBe(true)
  })

  it.each(['scene.json', 'package.json', 'assets/custom/enemy/data.json', 'assets/my-composite.json'])(
    'does not rebuild for %s',
    (file) => {
      expect(BUNDLE_SOURCES.test(file)).toBe(false)
    }
  )
})

describe('bundleWatchIgnored', () => {
  const root = path.resolve('/scene')
  const ignored = bundleWatchIgnored(root, path.join(root, 'bin', 'index.js'))

  it('watches scene code and composites', () => {
    expect(ignored(path.join(root, 'src', 'index.ts'))).toBe(false)
    expect(ignored(path.join(root, 'assets', 'scene', 'main.composite'))).toBe(false)
  })

  it('skips version control, editor and agent folders, such as synced agent skills', () => {
    expect(ignored(path.join(root, '.claude'))).toBe(true)
    expect(ignored(path.join(root, '.claude', 'skills', 'add-3d-models', 'SKILL.md'))).toBe(true)
    expect(ignored(path.join(root, '.agents', 'skills', 'promote-scene', 'scripts', 'video', 'src', 'Root.tsx'))).toBe(
      true
    )
    expect(ignored(path.join(root, '.git', 'HEAD'))).toBe(true)
    expect(ignored(path.join(root, '.editor', 'thumbnail.png'))).toBe(true)
  })

  it('watches other folders that start with a dot, which scene code may import from', () => {
    expect(ignored(path.join(root, 'src', '.generated', 'index.ts'))).toBe(false)
    expect(ignored(path.join(root, '.shared', 'utils.ts'))).toBe(false)
  })

  it('skips dependencies, build output and generated files', () => {
    expect(ignored(path.join(root, 'node_modules', 'x', 'index.ts'))).toBe(true)
    expect(ignored(path.join(root, 'dist', 'index.js'))).toBe(true)
    expect(ignored(path.join(root, 'bin', 'index.js'))).toBe(true)
    expect(ignored(path.join(root, 'main.crdt'))).toBe(true)
    expect(ignored(path.join(root, 'types.d.ts'))).toBe(true)
  })

  it('does not skip the scene root itself', () => {
    expect(ignored(root)).toBe(false)
  })

  it('does not skip a scene whose own path passes through a dot folder', () => {
    const hidden = path.resolve('/home/.scenes/my-scene')
    expect(bundleWatchIgnored(hidden, path.join(hidden, 'bin', 'index.js'))(path.join(hidden, 'src', 'index.ts'))).toBe(
      false
    )
  })
})
