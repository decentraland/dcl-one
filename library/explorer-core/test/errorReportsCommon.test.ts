// DOMAIN: the rules both web reporters share: what is made of an error before the SDK sees it, and what an event loses before it is sent.

import { describe, expect, it } from 'vitest'
import { eventFrames, mechanismOf, pageKey, stripEvent, thrownValue } from '../lib/errorReportsCommon'

describe('the error handed to the SDK', () => {
  it('is the error itself when it is an object, and for a caught one whatever it is', () => {
    const error = new Error('boom')
    expect(thrownValue({ kind: 'onerror', error })).toBe(error)
    expect(thrownValue({ kind: 'unhandledrejection', error: { code: 4001 } })).toEqual({ code: 4001 })
    expect(thrownValue({ kind: 'caught', error: 'a string' })).toBe('a string')
  })

  it('is made from the text and place of an uncaught error that has no object, with no stack of ours', () => {
    const made = thrownValue({ kind: 'onerror', error: null, message: 'Uncaught oops', filename: 'https://example.test/a.js', lineno: 3, colno: 7 }) as Error
    expect(made.message).toBe('Uncaught oops')
    expect(made.stack).toBe('Error: Uncaught oops\n    at https://example.test/a.js:3:7')
    expect((thrownValue({ kind: 'onerror', error: undefined, message: 'no place' }) as Error).stack).toBe('')
  })

  it('names a rejection with a primitive reason', () => {
    const made = thrownValue({ kind: 'unhandledrejection', error: 42 }) as Error
    expect(made.name).toBe('UnhandledRejection')
    expect(made.message).toBe('Non-Error promise rejection captured with value: 42')
  })

  it('has a mechanism per kind', () => {
    expect([mechanismOf('onerror'), mechanismOf('unhandledrejection'), mechanismOf('caught')]).toEqual(['onerror', 'onunhandledrejection', 'react.error_boundary'])
  })
})

describe('an event before it is sent', () => {
  const event = {
    message: 'm',
    server_name: 'a-machine',
    request: { url: 'https://example.test/?token=x' },
    user: { id: 'u' },
    exception: { values: [{ type: 'Error', value: 'v', stacktrace: { frames: [{ filename: 'https://example.test/a.js' }, { filename: 'https://example.test/b.js' }] } }] }
  }

  it('loses the server name, the request and the user, and is scrubbed by the rule it is given', () => {
    const sent = stripEvent(event, (text) => text.toUpperCase())
    expect(sent).not.toHaveProperty('server_name')
    expect(sent).not.toHaveProperty('request')
    expect(sent).not.toHaveProperty('user')
    expect([sent.message, sent.exception?.values?.[0]?.value]).toEqual(['M', 'V'])
    // the original is left as it was
    expect(event.message).toBe('m')
  })

  it('has the files of its frames, and a key made of its type, text and innermost file', () => {
    expect(eventFrames(event)).toEqual(['https://example.test/a.js', 'https://example.test/b.js'])
    expect(pageKey(event)).toBe('Error|v|https://example.test/b.js')
  })
})
