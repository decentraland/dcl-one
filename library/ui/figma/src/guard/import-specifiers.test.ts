import { beforeEach, describe, expect, it } from 'vitest'
import { importSpecifiers } from './import-specifiers.js'

describe('when the specifiers of a source file are read', () => {
  let found: string[]

  describe.each([
    ['a static import', "import a from './a'", ['./a']],
    ['a type-only import', "import type { A } from './a'", ['./a']],
    ['a named re-export', "export { a } from './a'", ['./a']],
    ['a namespace re-export', "export * as a from './a'", ['./a']],
    ['an import type', "type A = typeof import('./a')", ['./a']],
    ['an import assignment', "import a = require('./a')", ['./a']],
    ['a require call', "const a = require('./a')", ['./a']],
    ['a require call on module', "const a = module.require('./a')", ['./a']],
    ['a require call on any object', "const a = loader?.require('./a')", ['./a']],
    ['a require call written with an escape', "const a = r\\u0065quire('./a')", ['./a']],
    ['a require call of a string with a suffix', "const a = require('./a' + suffix)", ['./a']],
    ['a module declaration', "declare module './a' {}", ['./a']],
    ['a module declaration without a body', "declare module './a'", ['./a']],
    ['a dependency list', "define(['./a', './b'], () => {})", ['./a', './b']],
    ['a named dependency list', "define('name', ['./a'], () => {})", ['./a']],
    ['a literal dynamic import', "export const load = () => import('./a')", ['./a']],
    [
      'a template literal without substitutions',
      'export const load = () => import(`./a`)',
      ['./a']
    ],
    ['a dynamic import of a string with a suffix', "import('./a' + suffix)", ['./a']],
    ['a constant', "const a = './a'; export const load = () => import(a)", ['./a']],
    [
      'a reassigned variable',
      "let a = './a'; a = './b'; export const load = () => import(a)",
      ['./a', './b']
    ],
    [
      'a constant behind another',
      "const a = './a'; const b = a; export const load = () => import(b)",
      ['./a']
    ],
    [
      'an asserted constant',
      "const a = ('./a' as string)!; export const load = () => import(a satisfies string)",
      ['./a']
    ],
    [
      'a property read by name',
      "const paths = { a: './a' }; export const load = () => import(paths.a)",
      ['./a']
    ],
    [
      'a property read by key',
      "const paths = { 'a-b': './a' }; export const load = () => import(paths['a-b'])",
      ['./a']
    ],
    [
      'an optional property read',
      "const paths = { a: './a' }; export const load = () => import(paths?.a)",
      ['./a']
    ],
    [
      'an assigned property',
      "const paths: Record<string, string> = {}; paths.a = './a'; export const load = () => import(paths.a)",
      ['./a']
    ],
    [
      'a shorthand property',
      "const a = './a'; const paths = { a }; export const load = () => import(paths.a)",
      ['./a']
    ],
    [
      'a namespace member',
      "namespace N { export const a = './a' } export const load = () => import(N.a)",
      ['./a']
    ],
    [
      'a reassigned namespace member',
      "namespace N { export let a = './a'; a = './b' } export const load = () => import(N.a)",
      ['./a', './b']
    ],
    [
      'a nested namespace member',
      "namespace N { export namespace M { export const a = './a' } } export const load = () => import(N.M.a)",
      ['./a']
    ],
    [
      'an ambient namespace member',
      "declare namespace N { const a = './a' } export const load = () => import(N.a)",
      ['./a']
    ],
    [
      'a namespace member behind a local constant',
      "namespace N { const a = './a'; export const b = a } export const load = () => import(N.b)",
      ['./a']
    ],
    [
      'a member that another block of the namespace exports',
      "namespace N { export const a = './a' } namespace N { export const load = () => import(a) }",
      ['./a']
    ],
    [
      'a member that another block of a nested namespace exports',
      "namespace N.M { export let a = './a' } namespace N.M { a = './b'; export const load = () => import(a) }",
      ['./a', './b']
    ],
    [
      'a property under a key computed from a constant',
      "const key = 'a'; const paths = { [key]: './a' }; export const load = () => import(paths.a)",
      ['./a']
    ],
    [
      'a property read with a key computed from a constant',
      "const key = 'a'; const paths = { a: './a' }; export const load = () => import(paths[key])",
      ['./a']
    ],
    [
      'a property assigned under a key computed from a constant',
      "const key = 'a'; const paths: Record<string, string> = {}; paths[key] = './a'; export const load = () => import(paths.a)",
      ['./a']
    ],
    [
      'a hoisted var',
      "export function load() { if (Math.random()) { var a = './a' } return import(a!) }",
      ['./a']
    ],
    [
      'a binding that refers to itself',
      "let a = './a'; a = a; export const load = () => import(a)",
      ['./a']
    ]
  ])('and it holds %s', (_, text, expected) => {
    beforeEach(() => {
      found = importSpecifiers('consumer.ts', text)
    })

    it('should list each specifier it can load', () => {
      expect(found.sort()).toEqual(expected)
    })
  })

  describe.each([
    [
      'a shadowing constant',
      "const a = './a'; export function load() { const a = './b'; return import(a) }",
      ['./b']
    ],
    ['a shadowing parameter', "const a = './a'; export const load = (a: string) => import(a)", []],
    [
      'a shadowing catch parameter',
      "const a = './a'; export async function load() { try { return 1 } catch (a) { return import(a as string) } }",
      []
    ],
    [
      'a member that another block of the namespace keeps to itself',
      "const a = './b'; namespace N { const a = './a' } namespace N { export const load = () => import(a) }",
      ['./b']
    ],
    [
      'a member that a namespace of another name exports',
      "namespace M { export const a = './a' } namespace N { declare const a: string; export const load = () => import(a) }",
      []
    ],
    [
      'a key computed from the property it names',
      "const paths: Record<string, string> = {}; paths[paths.a!] = './a'; export const load = () => import(paths.a!)",
      []
    ],
    [
      'a block-scoped constant out of reach',
      "{ const a = './a' } declare const a: string; export const load = () => import(a)",
      []
    ],
    [
      'a computed specifier',
      "const a = './a'; export const load = (b: string) => import(a + b)",
      []
    ],
    [
      'a string that only looks like an import',
      "export const cases = [{ from: './a' }, 'import(\"./b\")']",
      []
    ]
  ])('and it holds %s', (_, text, expected) => {
    beforeEach(() => {
      found = importSpecifiers('consumer.ts', text)
    })

    it('should follow the lexical binding only', () => {
      expect(found).toEqual(expected)
    })
  })

  describe('and the parser refuses the text', () => {
    let read: () => string[]

    beforeEach(() => {
      read = () =>
        importSpecifiers(
          '/repository/consumer.ts',
          "import a from './a'\nexport const load = () => import('./b'\n"
        )
    })

    it('should throw with the name of the file', () => {
      expect(read).toThrow(/^Cannot read the imports of \/repository\/consumer\.ts: /)
    })
  })

  describe('and the parser refuses a text that spells no import', () => {
    beforeEach(() => {
      found = importSpecifiers('consumer.ts', 'export const a = (\n')
    })

    it('should list nothing', () => {
      expect(found).toEqual([])
    })
  })

  describe.each([
    ['JSX', "export const a = <div>{import('./a')}</div>"],
    ['a type annotation', "export const load = (name: string) => import('./a')"]
  ])('and a .js file holds %s', (_, text) => {
    beforeEach(() => {
      found = importSpecifiers('consumer.js', text)
    })

    it('should read it as TypeScript with JSX', () => {
      expect(found).toEqual(['./a'])
    })
  })

  describe.each([
    ['consumer.js', "const a = require('./a')\nif (!a) return\nmodule.exports = a\n"],
    ['consumer.jsx', "const a = require('./a')\nif (!a) return\nmodule.exports = <a />\n"],
    ['consumer.js', "const a: unknown = require('./a')\nif (!a) return\n"]
  ])('and %s is a CommonJS module that returns at the top level', (file, text) => {
    beforeEach(() => {
      found = importSpecifiers(file, text)
    })

    it('should read it as a CommonJS module', () => {
      expect(found).toEqual(['./a'])
    })
  })

  describe('and a .ts file returns at the top level', () => {
    let read: () => string[]

    beforeEach(() => {
      read = () => importSpecifiers('consumer.ts', "const a = require('./a')\nif (!a) return\n")
    })

    it('should throw: only a JavaScript file is read again as a CommonJS module', () => {
      expect(read).toThrow(/^Cannot read the imports of consumer\.ts: /)
    })
  })

  describe('and a .js file parses in no dialect', () => {
    let read: () => string[]

    beforeEach(() => {
      read = () => importSpecifiers('consumer.js', "const a = require('./a'\n")
    })

    it('should throw with the name of the file', () => {
      expect(read).toThrow(/^Cannot read the imports of consumer\.js: /)
    })
  })
})
