import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parseArgs, specPatterns } from '../scripts/e2e.ts'

describe('e2e groups', () => {
  test('a run that names no group runs InWorld and Visual, never the showcase', () => {
    const { groups } = parseArgs([])
    assert.deepEqual(groups, ['inworld', 'visual'])
    assert.deepEqual(specPatterns(groups), ['specs/*.test.ts', 'specs/visual/*.test.ts'])
  })

  test('the showcase runs only when named', () => {
    const { groups } = parseArgs(['--showcase', '--filter', 'S4'])
    assert.deepEqual(groups, ['showcase'])
    assert.deepEqual(specPatterns(groups), ['specs/showcase/*.test.ts'])
  })
})
