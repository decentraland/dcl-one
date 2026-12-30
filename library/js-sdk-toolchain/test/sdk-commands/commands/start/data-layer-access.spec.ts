import {
  createDataLayerAccess,
  defaultServerHost,
  isLoopbackHost,
  isOriginAllowed,
  isTokenValid,
  refuseDataLayerRequest
} from '../../../../packages/@dcl/sdk-commands/src/commands/start/data-layer/access'

describe('defaultServerHost', () => {
  it('should be this machine only with the data layer', () => {
    expect(defaultServerHost({ withDataLayer: true })).toBe('127.0.0.1')
  })

  it('should be every address when a phone has to reach the preview', () => {
    expect(defaultServerHost({ withDataLayer: true, isMobile: true })).toBe('0.0.0.0')
  })

  it('should be every address without the data layer', () => {
    expect(defaultServerHost({})).toBe('0.0.0.0')
    expect(defaultServerHost({ isMobile: true })).toBe('0.0.0.0')
  })
})

describe('isLoopbackHost', () => {
  it.each(['localhost', 'LOCALHOST', 'app.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]'])(
    'should say %s is this machine',
    (host) => {
      expect(isLoopbackHost(host)).toBe(true)
    }
  )

  it.each([
    '0.0.0.0',
    '192.168.1.20',
    '10.0.0.1',
    '::',
    'example.org',
    'localhost.example.org',
    '127.0.0.1.example.org'
  ])('should say %s is not this machine only', (host) => {
    expect(isLoopbackHost(host)).toBe(false)
  })
})

describe('isOriginAllowed', () => {
  it('should accept a request with no origin', () => {
    expect(isOriginAllowed(null)).toBe(true)
    expect(isOriginAllowed(undefined)).toBe(true)
  })

  it.each(['http://localhost:8000', 'http://127.0.0.1:5173', 'http://[::1]:3000', 'https://localhost'])(
    'should accept the page %s',
    (origin) => {
      expect(isOriginAllowed(origin)).toBe(true)
    }
  )

  it.each(['https://example.org', 'http://192.168.1.20:8000', 'http://localhost.example.org', 'null', 'not an origin'])(
    'should not accept the page %s',
    (origin) => {
      expect(isOriginAllowed(origin)).toBe(false)
    }
  )

  it('should accept a listed origin', () => {
    expect(isOriginAllowed('https://example.org', ['https://example.org'])).toBe(true)
    expect(isOriginAllowed('https://other.example.org', ['https://example.org'])).toBe(false)
  })
})

describe('isTokenValid', () => {
  it('should accept any request when no token is expected', () => {
    expect(isTokenValid(undefined, null)).toBe(true)
    expect(isTokenValid('', 'anything')).toBe(true)
  })

  it('should accept only the expected token', () => {
    expect(isTokenValid('expected', 'expected')).toBe(true)
    expect(isTokenValid('expected', 'other')).toBe(false)
    expect(isTokenValid('expected', 'expected-and-more')).toBe(false)
    expect(isTokenValid('expected', '')).toBe(false)
    expect(isTokenValid('expected', null)).toBe(false)
  })
})

describe('createDataLayerAccess', () => {
  it('should ask for no token when the server answers only this machine', () => {
    expect(createDataLayerAccess({ host: '127.0.0.1' })).toEqual({ allowedOrigins: [], generated: false })
  })

  it('should keep the given token', () => {
    expect(createDataLayerAccess({ host: '127.0.0.1', token: 'given' })).toEqual({
      token: 'given',
      allowedOrigins: [],
      generated: false
    })
    expect(createDataLayerAccess({ host: '0.0.0.0', token: 'given' }).generated).toBe(false)
  })

  it('should make a token when the server answers other machines and none was given', () => {
    const first = createDataLayerAccess({ host: '0.0.0.0' })
    const second = createDataLayerAccess({ host: '0.0.0.0' })
    expect(first.generated).toBe(true)
    expect(first.token).toMatch(/^[0-9a-f]{32}$/)
    expect(second.token).not.toBe(first.token)
  })

  it('should read the list of origins', () => {
    expect(
      createDataLayerAccess({ host: '127.0.0.1', allowedOrigins: ' https://example.org, ,https://other.example.org' })
        .allowedOrigins
    ).toEqual(['https://example.org', 'https://other.example.org'])
  })
})

describe('refuseDataLayerRequest', () => {
  const access = { token: 'expected', allowedOrigins: [] }

  it('should let the editor of this machine in with the token', () => {
    expect(refuseDataLayerRequest(access, 'http://localhost:8000', 'expected')).toBeUndefined()
    expect(refuseDataLayerRequest({ allowedOrigins: [] }, 'http://localhost:8000', null)).toBeUndefined()
  })

  it('should answer 403 to a page of another origin, with or without the token', () => {
    expect(refuseDataLayerRequest(access, 'https://example.org', 'expected')?.status).toBe(403)
    expect(refuseDataLayerRequest({ allowedOrigins: [] }, 'https://example.org', null)?.status).toBe(403)
  })

  it('should answer 401 to a request without the token', () => {
    expect(refuseDataLayerRequest(access, 'http://localhost:8000', null)?.status).toBe(401)
    expect(refuseDataLayerRequest(access, null, 'other')?.status).toBe(401)
  })
})
