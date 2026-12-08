
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = __dirname

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    // Forward slashes on every platform, so the `test/` match below holds on Windows too.
    return statSync(path).isDirectory() ? walk(path) : [relative(ROOT, path).split(sep).join('/')]
  })
}

const all = walk(ROOT)
const isTest = (file: string): boolean => /\.test\.tsx?$/.test(file)
const sources = all.filter((file) => file !== 'README.md')
const modules = sources.filter((file) => !isTest(file))

function specifiers(source: string): string[] {
  return [
    ...source.matchAll(/^\s*(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm),
    ...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
    ...source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)
  ].map((m) => m[1] as string)
}

const PACKAGES = [/^@hud-host$/, /^@noble\/(hashes|curves)\/[\w./-]+$/]
const TEST_PACKAGES = [/^vitest$/, /^node:\w+$/]

describe('library/explorer-core', () => {
  it('holds TypeScript modules and the shared commerce receipt contract', () => {
    expect(modules.filter((file) => !file.endsWith('.ts'))).toEqual(['features/shop/commerceWire.json'])
  })

  it.each(sources)('%s imports only the core and the allowed packages', (file) => {
    const testCode = isTest(file) || file.startsWith('test/')
    const allowed = testCode ? [...PACKAGES, ...TEST_PACKAGES] : PACKAGES
    const wrong = specifiers(readFileSync(join(ROOT, file), 'utf8')).filter((spec) => {
      if (spec.startsWith('.')) return !resolve(dirname(join(ROOT, file)), spec).startsWith(ROOT + sep)
      return !allowed.some((pattern) => pattern.test(spec))
    })
    expect(wrong).toEqual([])
  })
})
