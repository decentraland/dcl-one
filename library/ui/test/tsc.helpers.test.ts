import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkAlone, tsc } from './tsc.helpers'

describe('when one source text is type-checked alone', () => {
  describe('and it holds an error', () => {
    it('should return the diagnostic of the text and not the one of the canary line', () => {
      expect(checkAlone('fixture.ts', 'export const a: number = "x"')).toEqual([
        {
          file: 'fixture.ts',
          line: 0,
          code: 2322,
          message: "Type 'string' is not assignable to type 'number'."
        }
      ])
    })
  })

  describe('and it holds no error', () => {
    it('should return no diagnostic', () => {
      expect(checkAlone('fixture.ts', 'export const a: number = 1\n')).toEqual([])
    })
  })

  describe('and it holds a syntax error', () => {
    it('should return the syntax diagnostic', () => {
      expect(
        checkAlone('fixture.ts', 'export const a: number =').map((diagnostic) => diagnostic.code)
      ).toEqual([1109])
    })
  })

  describe('and the checker skips the file', () => {
    it('should throw instead of reporting a clean file', () => {
      expect(() =>
        checkAlone('fixture.ts', '// @ts-nocheck\nexport const a: number = "x"')
      ).toThrow('tsc did not type-check fixture.ts')
    })
  })

  describe('and the command reports a diagnostic that names no file', () => {
    it('should throw with that diagnostic', () => {
      expect(() => checkAlone('fixture.js', 'export const a = 1')).toThrow(
        /^tsc checked no file: error TS6504: /
      )
    })
  })
})

describe('when tsc runs in a folder', () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'tsc-test-'))
    writeFileSync(path.join(directory, 'fixture.ts'), 'export const a: number = "x"\n')
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  describe('and a global type the compiler needs is missing', () => {
    it('should throw instead of returning the diagnostics of an unchecked file', () => {
      expect(() => tsc(directory, ['--noLib', '--noEmit', 'fixture.ts'])).toThrow(
        /^tsc checked no file: error TS2318: Cannot find global type /
      )
    })
  })

  describe.each([
    ['tsconfig.json', "Option 'checkJs' cannot be specified without specifying option 'allowJs'"],
    [
      'tsconfig.app.json',
      "Option 'checkJs' cannot be specified without specifying option 'allowJs'"
    ]
  ])('and %s states an option the compiler rejects', (config, message) => {
    beforeEach(() => {
      writeFileSync(
        path.join(directory, config),
        JSON.stringify({
          compilerOptions: { strict: true, noEmit: true, checkJs: true, allowJs: false },
          files: ['fixture.ts']
        })
      )
    })

    it('should throw instead of returning the diagnostics of an unchecked file', () => {
      expect(() => tsc(directory, ['-p', config])).toThrow(
        `tsc checked no file: ${config}: error TS5052: ${message}`
      )
    })
  })

  describe('and a tsconfig.json states options the compiler accepts', () => {
    beforeEach(() => {
      writeFileSync(
        path.join(directory, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ['fixture.ts'] })
      )
    })

    it('should return the diagnostics of the files', () => {
      expect(tsc(directory, ['-p', '.']).map(({ file, code }) => [file, code])).toEqual([
        ['fixture.ts', 2322]
      ])
    })
  })
})
