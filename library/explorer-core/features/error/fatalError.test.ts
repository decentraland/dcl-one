import { describe, expect, it } from 'vitest'
import { preferFatalError, type FatalError } from './fatalError'

describe('preferFatalError', () => {
  it('accepts the first report', () => {
    const first: FatalError = { source: 'runtime', message: 'stalled' }
    expect(preferFatalError(null, first)).toBe(first)
  })

  const cases = [
    ['bridge', 'realm', true],
    ['realm', 'bridge', false],
    ['realm', 'runtime', true],
    ['runtime', 'realm', false],
    ['runtime', 'launch', true],
    ['runtime', 'react', true],
    ['launch', 'runtime', false],
    ['react', 'runtime', false],
    ['launch', 'react', false],
    ['react', 'launch', false],
    ['launch', 'launch', false],
    ['react', 'react', false],
    ['bridge', 'bridge', false],
    ['realm', 'realm', true],
    ['runtime', 'runtime', true]
  ] as const

  it.each(cases)('given %s followed by %s, replace the first report = %s', (previous, next, replace) => {
    const first = { source: previous, message: 'first report' }
    const second = { source: next, message: 'second report' }
    expect(preferFatalError(first, second)).toBe(replace ? second : first)
  })
})
