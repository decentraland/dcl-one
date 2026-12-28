// DOMAIN: which of two errors the session shows. A crash nothing survives is never replaced by, nor
// hidden behind, an error the player can dismiss.

import { describe, expect, it } from 'vitest'
import { preferFatalError, type FatalError } from '../features/error/fatalError'

const error = (source: FatalError['source'], message: string = source): FatalError => ({ source, message })

describe('preferFatalError', () => {
  it('shows the first error', () => {
    expect(preferFatalError(null, error('bridge'))).toEqual(error('bridge'))
  })

  it.each(['realm', 'runtime', 'bridge'] as const)('puts a failed start-up over a %s error, and keeps it there', (source) => {
    expect(preferFatalError(error(source), error('launch'))).toEqual(error('launch'))
    expect(preferFatalError(error('launch'), error(source))).toEqual(error('launch'))
    expect(preferFatalError(error('react'), error(source))).toEqual(error('react'))
  })

  it('keeps the first failed start-up, whose cause a later one only follows from', () => {
    expect(preferFatalError(error('launch', 'first'), error('launch', 'second')).message).toBe('first')
  })

  it.each(['realm', 'runtime'] as const)('takes the newer of two %s errors', (source) => {
    expect(preferFatalError(error(source, 'first'), error(source, 'second')).message).toBe('second')
  })
})
