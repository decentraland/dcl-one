import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { runBin } from './bin.helpers'

// `.oxlintrc.json` names some rules and takes the others from the correctness category, whose members an oxlint
// release may change without a difference in that file. `lint-rules.json` records what `oxlint --print-config`
// prints: the rules of every file, before any override, and the rules each override names. It does not print the
// correctness rules that the plugin of an override adds to its files (the `react` plugin for the Review and the
// gallery), so those are not compared. After reading a difference, refresh it with
// `pnpm exec oxlint --print-config > test/lint-rules.json && pnpm exec prettier --write test/lint-rules.json`.
type Resolved = {
  rules: Record<string, unknown>
  overrides: { files: string[]; plugins: string[] | null; rules: Record<string, unknown> }[]
}

describe('when oxlint resolves the lint configuration of the library', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const overrides = ({ overrides }: Resolved) =>
    overrides.map(({ files, plugins, rules }) => ({
      files,
      plugins: plugins && [...plugins].sort(),
      rules
    }))
  let resolved: Resolved
  let recorded: Resolved

  // One thread: a pool of every CPU thread is slow to start on a large, loaded machine.
  beforeAll(() => {
    const { stdout, stderr, status } = runBin(
      'oxlint',
      'oxlint',
      ['--threads=1', '--print-config'],
      root
    )
    if (status !== 0) throw new Error(`oxlint --print-config failed: ${stderr || stdout}`)
    resolved = JSON.parse(stdout) as Resolved
    recorded = JSON.parse(readFileSync(path.join(root, 'test/lint-rules.json'), 'utf8')) as Resolved
  }, 60_000)

  it('should give every file, before any override, exactly the recorded rules', () => {
    expect(resolved.rules).toEqual(recorded.rules)
  })

  it('should name in each override exactly the recorded rules', () => {
    expect(overrides(resolved)).toEqual(overrides(recorded))
  })

  it('should record the rules carried from the eslint configuration that no entry names', () => {
    expect(Object.keys(recorded.rules)).toEqual(
      expect.arrayContaining(['no-const-assign', 'no-dupe-keys', 'no-unsafe-finally', 'use-isnan'])
    )
  })
})
