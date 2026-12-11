import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const SCRIPT = resolve(__dirname, '../../scripts/bundle-declarations.mts')

const ENTRY = `
export { Shape } from './shape';
/** @alpha */
export declare function experiment(): void;
`
const SHAPE = `
import { Size } from './size';
export interface Shape {
    size: Size;
    /** @internal */
    secret: number;
}
`
const SIZE = `export type Size = { width: number };\n`

describe('bundle-declarations', () => {
  let dir: string

  function bundle(names: string, env: Record<string, string> = {}) {
    writeFileSync(join(dir, 'etc/playground-assets.names.txt'), names)
    // CI runs the tests with UPDATE_SNAPSHOTS set: only the test that names it passes it on.
    const { UPDATE_SNAPSHOTS: _unset, ...inherited } = process.env
    const result = spawnSync(process.execPath, [SCRIPT, dir], { env: { ...inherited, ...env } })
    return { status: result.status, stderr: result.stderr.toString() }
  }
  const read = (file: string) => readFileSync(join(dir, file), 'utf8')

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rollup-'))
    mkdirSync(join(dir, 'dist'))
    mkdirSync(join(dir, 'etc'))
    writeFileSync(join(dir, 'dist/index.d.ts'), ENTRY)
    writeFileSync(join(dir, 'dist/shape.d.ts'), SHAPE)
    writeFileSync(join(dir, 'dist/size.d.ts'), SIZE)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  describe('when a declaration uses one that the entry does not export', () => {
    it('fails and names it', () => {
      const result = bundle('Shape public\nexperiment alpha\n')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('The entry does not export: Size')
    })
  })

  describe('when the entry exports every declaration', () => {
    const NAMES = 'Shape public\nSize public\nexperiment alpha\n'

    beforeEach(() => {
      writeFileSync(join(dir, 'dist/index.d.ts'), ENTRY + `export { Size } from './size';\n`)
    })

    it('writes the public rollup without the alpha and internal declarations', () => {
      expect(bundle(NAMES)).toEqual({ status: 0, stderr: '' })
      const rollup = read('dist/index.bundled.d.ts')
      expect(rollup).toContain('export declare interface Shape')
      expect(rollup).toContain('export declare type Size')
      expect(rollup).not.toContain('secret: number')
      expect(rollup).not.toContain('function experiment')
      expect(read('dist/alpha.d.ts')).toContain('export declare function experiment(): void;')
      expect(read('dist/playground-assets.d.ts')).toContain('secret: number')
    })

    it('fails when the tracked list has no line for an exported name', () => {
      const result = bundle('Shape public\nexperiment alpha\n')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('+ Size public')
    })

    it('fails when the tracked list has a name that is not exported', () => {
      const result = bundle(NAMES + 'removed public\n')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('- removed public')
    })

    it('writes the tracked list when UPDATE_SNAPSHOTS is set', () => {
      expect(bundle('', { UPDATE_SNAPSHOTS: 'true' }).status).toBe(0)
      expect(read('etc/playground-assets.names.txt')).toBe(NAMES)
    })
  })

  describe('when a public declaration names an alpha one', () => {
    const NAMES = 'Draft alpha\nShape public\nSize public\nexperiment alpha\nplan public\n'

    beforeEach(() => {
      writeFileSync(
        join(dir, 'dist/index.d.ts'),
        ENTRY +
          `export { Size } from './size';\n` +
          `/** @alpha */\nexport interface Draft { size: number }\n` +
          `export declare function plan(): Draft;\n`
      )
    })

    it('fails on each rollup that left the alpha declaration out, and names it', () => {
      const result = bundle(NAMES)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('--noEmit --strict rejects a declaration rollup')
      expect(result.stderr).toMatch(/dist\/index\.bundled\.d\.ts\(\d+,\d+\): error TS2304: Cannot find name 'Draft'\./)
      expect(result.stderr).toMatch(/dist\/beta\.d\.ts\(\d+,\d+\): error TS2304: Cannot find name 'Draft'\./)
      expect(result.stderr).not.toContain('dist/alpha.d.ts')
      expect(result.stderr).not.toContain('dist/playground-assets.d.ts')
      expect(read('dist/index.bundled.d.ts')).toContain('/* Excluded from this release type: Draft */')
    })

    it('passes when the declaration that names it is alpha too', () => {
      writeFileSync(
        join(dir, 'dist/index.d.ts'),
        ENTRY +
          `export { Size } from './size';\n` +
          `/** @alpha */\nexport interface Draft { size: number }\n` +
          `/** @alpha */\nexport declare function plan(): Draft;\n`
      )
      expect(bundle(NAMES.replace('plan public', 'plan alpha'))).toEqual({ status: 0, stderr: '' })
    })
  })

  describe('when a public declaration names an alpha one that the DOM also has', () => {
    it('fails: a scene compiles without the DOM, so the name is not found', () => {
      writeFileSync(
        join(dir, 'dist/index.d.ts'),
        ENTRY +
          `export { Size } from './size';\n` +
          `/** @alpha */\nexport interface Event { size: number }\n` +
          `export declare function plan(): Event;\n`
      )
      const result = bundle('Event alpha\nShape public\nSize public\nexperiment alpha\nplan public\n')
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/dist\/index\.bundled\.d\.ts\(\d+,\d+\): error TS2304: Cannot find name 'Event'\./)
      expect(result.stderr).not.toContain('dist/alpha.d.ts')
    })
  })

  describe('when two modules declare one name', () => {
    it('stops at the first one, and names it', () => {
      writeFileSync(
        join(dir, 'dist/other.d.ts'),
        `type Size = { height: number };\nexport declare function area(size: Size): number;\n`
      )
      writeFileSync(
        join(dir, 'dist/index.d.ts'),
        ENTRY + `export { Size } from './size';\nexport { area } from './other';\n`
      )
      const result = bundle('Shape public\nSize public\narea public\nexperiment alpha\n')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Two declarations have one name: Size')
    })
  })

  describe('when a rollup has a declaration that the compiler rejects', () => {
    it('fails with the line of the compiler', () => {
      writeFileSync(
        join(dir, 'dist/index.d.ts'),
        ENTRY + `export { Size } from './size';\nexport declare const wrong: Missing;\n`
      )
      const result = bundle('Shape public\nSize public\nexperiment alpha\nwrong public\n')
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/dist\/alpha\.d\.ts\(\d+,\d+\): error TS2304: Cannot find name 'Missing'\./)
    })
  })
})
