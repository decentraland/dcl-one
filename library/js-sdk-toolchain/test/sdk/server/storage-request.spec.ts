/**
 * Tests for storageRequest: storage requests go through `~system/SceneStorage`
 * when the engine offers it, and fall back to a signed fetch to the storage
 * server URL when it does not.
 */
import type { FetchResult } from '../../../packages/@dcl/sdk/src/server/utils'
import type { StorageRequest } from '../../../packages/@dcl/sdk/src/server/storage-request'

const mockGetRealm = jest.fn()
const mockSignedFetch = jest.fn()
const mockRequest = jest.fn()

jest.mock('~system/Runtime', () => ({ getRealm: (req: unknown) => mockGetRealm(req) }), { virtual: true })
jest.mock('~system/SignedFetch', () => ({ signedFetch: (req: unknown) => mockSignedFetch(req) }), { virtual: true })
jest.mock('../../../packages/@dcl/sdk/src/network', () => ({ isServer: () => true }))

const encoder = new TextEncoder()
const decoder = new TextDecoder()

type StorageRequestFn = <T = unknown>(request: StorageRequest) => Promise<FetchResult<T>>

function withSceneStorage(): void {
  jest.doMock('~system/SceneStorage', () => ({ request: (req: unknown) => mockRequest(req) }), { virtual: true })
}

// What the QuickJS runtime throws on an engine without the module; V8 throws "invalid module request"
function withoutSceneStorage(message = "Cannot find module '~system/SceneStorage'"): void {
  jest.doMock(
    '~system/SceneStorage',
    () => {
      throw new Error(message)
    },
    { virtual: true }
  )
}

async function loadStorageRequest(): Promise<StorageRequestFn> {
  return (await import('../../../packages/@dcl/sdk/src/server/storage-request')).storageRequest
}

function engineResponse(status: number, body?: string): { status: number; body?: Uint8Array } {
  return { status, body: body === undefined ? undefined : encoder.encode(body) }
}

function sentBody(call: number): string {
  return decoder.decode(mockRequest.mock.calls[call][0].body)
}

describe('storageRequest', () => {
  let storageRequest: StorageRequestFn

  beforeEach(() => {
    jest.resetModules()
    jest.spyOn(console, 'error').mockImplementation(() => {})
    mockGetRealm.mockResolvedValue({ realmInfo: { isPreview: false, baseUrl: 'https://realm.decentraland.org' } })
    mockSignedFetch.mockResolvedValue({ ok: true, status: 200, statusText: 'OK', body: '{"value":"from-url"}' })
  })

  afterEach(() => {
    jest.resetAllMocks()
    jest.restoreAllMocks()
  })

  describe('when the engine offers ~system/SceneStorage', () => {
    beforeEach(async () => {
      withSceneStorage()
      storageRequest = await loadStorageRequest()
    })

    describe('and a GET answers 200', () => {
      let result: FetchResult<{ value: string }>

      beforeEach(async () => {
        mockRequest.mockResolvedValueOnce(engineResponse(200, '{"value":"stored"}'))
        result = await storageRequest<{ value: string }>({ method: 'GET', path: '/values/a%2Fb' })
      })

      it('should send the method and the encoded path with no query, body or content type', () => {
        expect(mockRequest).toHaveBeenCalledWith({
          method: 'GET',
          path: '/values/a%2Fb',
          query: undefined,
          body: undefined,
          contentType: undefined
        })
      })

      it('should resolve with the parsed body and the status', () => {
        expect(result).toEqual([null, { value: 'stored' }, 200])
      })

      it('should not use signedFetch', () => {
        expect(mockSignedFetch).not.toHaveBeenCalled()
      })
    })

    describe('and a GET carries a query', () => {
      beforeEach(async () => {
        mockRequest.mockResolvedValueOnce(engineResponse(200, '{"data":[]}'))
        await storageRequest({ method: 'GET', path: '/values', query: 'prefix=a%20b&limit=10' })
      })

      it('should pass the query as given, without a leading ?', () => {
        expect(mockRequest.mock.calls[0][0].query).toBe('prefix=a%20b&limit=10')
      })
    })

    describe('and the query is empty', () => {
      beforeEach(async () => {
        mockRequest.mockResolvedValueOnce(engineResponse(200, '{"data":[]}'))
        await storageRequest({ method: 'GET', path: '/values', query: '' })
      })

      it('should leave the query out', () => {
        expect(mockRequest.mock.calls[0][0].query).toBeUndefined()
      })
    })

    describe('and a PUT carries a JSON body', () => {
      let result: FetchResult<unknown>

      beforeEach(async () => {
        mockRequest.mockResolvedValueOnce(engineResponse(204))
        result = await storageRequest({
          method: 'PUT',
          path: '/players/0xabc/values/k',
          body: '{"value":"ñ"}',
          contentType: 'application/json'
        })
      })

      it('should send the method, path and content type', () => {
        expect(mockRequest).toHaveBeenCalledWith(
          expect.objectContaining({ method: 'PUT', path: '/players/0xabc/values/k', contentType: 'application/json' })
        )
      })

      it('should send the body as UTF-8 bytes', () => {
        expect(sentBody(0)).toBe('{"value":"ñ"}')
      })

      it('should resolve with an empty object for an empty 2xx body', () => {
        expect(result).toEqual([null, {}, 204])
      })
    })

    describe('and a DELETE answers 404', () => {
      let result: FetchResult<unknown>

      beforeEach(async () => {
        mockRequest.mockResolvedValueOnce(engineResponse(404, '{"error":"not found"}'))
        result = await storageRequest({ method: 'DELETE', path: '/values/k' })
      })

      it('should send a DELETE with no body', () => {
        expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'DELETE', body: undefined }))
      })

      it('should resolve with the status as the same error a failed signed fetch gives', () => {
        expect(result).toEqual(['404 Not Found', null, 404])
      })
    })

    describe('and the engine answers SSE_UNAVAILABLE', () => {
      let result: FetchResult<{ value: string }>

      beforeEach(async () => {
        mockRequest.mockResolvedValue({ error: 0 })
        await storageRequest({ method: 'GET', path: '/env/KEY' })
        result = await storageRequest<{ value: string }>({ method: 'GET', path: '/env/KEY' })
      })

      it('should fall back to a signed fetch to the storage server URL', () => {
        expect(mockSignedFetch).toHaveBeenLastCalledWith({ url: 'https://storage.decentraland.org/env/KEY' })
      })

      it('should resolve with the signed fetch response', () => {
        expect(result).toEqual([null, { value: 'from-url' }, 200])
      })

      it('should ask the engine again on the next request', () => {
        expect(mockRequest).toHaveBeenCalledTimes(2)
      })
    })

    describe('and the engine answers SSE_UNAVAILABLE by name', () => {
      beforeEach(async () => {
        mockRequest.mockResolvedValueOnce({ error: 'SSE_UNAVAILABLE' })
        await storageRequest({ method: 'GET', path: '/env/KEY' })
      })

      it('should fall back to a signed fetch', () => {
        expect(mockSignedFetch).toHaveBeenCalledWith({ url: 'https://storage.decentraland.org/env/KEY' })
      })
    })

    describe.each([
      [1, 'storage request rejected by the engine as invalid'],
      [2, 'too many storage requests in flight'],
      [3, 'storage service could not be reached']
    ])('and the engine answers error %s', (code, message) => {
      let result: FetchResult<unknown>

      beforeEach(async () => {
        mockRequest.mockResolvedValueOnce({ error: code })
        result = await storageRequest({ method: 'GET', path: '/values/k' })
      })

      it('should resolve with an error and no status, as a failed signed fetch does', () => {
        expect(result).toEqual([message, null, undefined])
      })

      it('should not fall back to a signed fetch', () => {
        expect(mockSignedFetch).not.toHaveBeenCalled()
      })
    })

    describe('and the call rejects with "not implemented by this host"', () => {
      let result: FetchResult<{ value: string }>

      beforeEach(async () => {
        mockRequest.mockRejectedValue(new Error('SceneStorage/Request is not implemented by this host'))
        await storageRequest({ method: 'GET', path: '/values/k' })
        result = await storageRequest<{ value: string }>({ method: 'GET', path: '/values/k' })
      })

      it('should fall back to a signed fetch', () => {
        expect(result).toEqual([null, { value: 'from-url' }, 200])
      })

      it('should not ask the engine again', () => {
        expect(mockRequest).toHaveBeenCalledTimes(1)
      })
    })

    describe('and the call rejects for another reason', () => {
      let first: FetchResult<unknown>
      let second: FetchResult<{ value: string }>

      beforeEach(async () => {
        mockRequest
          .mockRejectedValueOnce(new Error('channel closed'))
          .mockResolvedValueOnce(engineResponse(200, '{"value":"stored"}'))
        first = await storageRequest({ method: 'GET', path: '/values/k' })
        second = await storageRequest<{ value: string }>({ method: 'GET', path: '/values/k' })
      })

      it('should resolve the failed request with the error and no status', () => {
        expect(first).toEqual(['channel closed', null, undefined])
      })

      it('should use the engine again for the next request', () => {
        expect(second).toEqual([null, { value: 'stored' }, 200])
      })

      it('should not fall back to a signed fetch', () => {
        expect(mockSignedFetch).not.toHaveBeenCalled()
      })
    })

    describe('and the scene runs in preview', () => {
      beforeEach(async () => {
        mockGetRealm.mockResolvedValue({ realmInfo: { isPreview: true, baseUrl: 'http://localhost:8000' } })
        await storageRequest({ method: 'GET', path: '/values/k' })
      })

      it('should not call the engine', () => {
        expect(mockRequest).not.toHaveBeenCalled()
      })

      it('should fetch from the local preview server', () => {
        expect(mockSignedFetch).toHaveBeenCalledWith({ url: 'http://localhost:8000/values/k' })
      })
    })
  })

  describe('when the engine does not have ~system/SceneStorage', () => {
    beforeEach(async () => {
      withoutSceneStorage()
      storageRequest = await loadStorageRequest()
    })

    describe('and a GET with a query is sent', () => {
      beforeEach(async () => {
        await storageRequest({ method: 'GET', path: '/players/0xabc/values', query: 'prefix=p%2F' })
      })

      it('should signed fetch the storage server URL with the query', () => {
        expect(mockSignedFetch).toHaveBeenCalledWith({
          url: 'https://storage.decentraland.org/players/0xabc/values?prefix=p%2F'
        })
      })
    })

    describe('and a PUT with a JSON body is sent', () => {
      beforeEach(async () => {
        await storageRequest({ method: 'PUT', path: '/values/k', body: '{"value":1}', contentType: 'application/json' })
      })

      it('should signed fetch with the method, content-type header and body', () => {
        expect(mockSignedFetch).toHaveBeenCalledWith({
          url: 'https://storage.decentraland.org/values/k',
          init: { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"value":1}' }
        })
      })
    })

    describe('and a DELETE is sent', () => {
      beforeEach(async () => {
        await storageRequest({ method: 'DELETE', path: '/values/k' })
      })

      it('should signed fetch with the method and no headers or body', () => {
        expect(mockSignedFetch).toHaveBeenCalledWith({
          url: 'https://storage.decentraland.org/values/k',
          init: { method: 'DELETE', headers: {} }
        })
      })
    })

    describe('and the realm cannot be resolved', () => {
      beforeEach(() => {
        mockGetRealm.mockRejectedValueOnce(new Error('realm down'))
      })

      it('should reject with the realm error', async () => {
        await expect(storageRequest({ method: 'GET', path: '/values/k' })).rejects.toThrow('realm down')
      })
    })
  })

  describe('when the V8 runtime rejects the module request', () => {
    beforeEach(async () => {
      withoutSceneStorage('invalid module request `~system/SceneStorage`')
      storageRequest = await loadStorageRequest()
      await storageRequest({ method: 'GET', path: '/values/k' })
    })

    it('should fall back to a signed fetch', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: 'https://storage.decentraland.org/values/k' })
    })
  })

  describe('when the module has no request function', () => {
    beforeEach(async () => {
      jest.doMock('~system/SceneStorage', () => ({}), { virtual: true })
      storageRequest = await loadStorageRequest()
      await storageRequest({ method: 'GET', path: '/values/k' })
    })

    it('should fall back to a signed fetch', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: 'https://storage.decentraland.org/values/k' })
    })
  })
})

describe('storage modules over ~system/SceneStorage', () => {
  beforeEach(() => {
    jest.resetModules()
    jest.spyOn(console, 'error').mockImplementation(() => {})
    mockGetRealm.mockResolvedValue({ realmInfo: { isPreview: false, baseUrl: 'https://realm.decentraland.zone' } })
    withSceneStorage()
  })

  afterEach(() => {
    jest.resetAllMocks()
    jest.restoreAllMocks()
  })

  describe('when EnvVar.get reads a variable', () => {
    let value: string

    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(200, '{"value":"secret-value"}'))
      const { EnvVar } = await import('../../../packages/@dcl/sdk/src/server/env-var')
      value = await EnvVar.get('API KEY')
    })

    it('should request the encoded /env path from the engine', () => {
      expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', path: '/env/API%20KEY' }))
    })

    it('should resolve with the value', () => {
      expect(value).toBe('secret-value')
    })
  })

  describe('when EnvVar.get falls back on an engine without the module', () => {
    let value: string

    beforeEach(async () => {
      withoutSceneStorage()
      mockSignedFetch.mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', body: '{"value":"v"}' })
      const { EnvVar } = await import('../../../packages/@dcl/sdk/src/server/env-var')
      value = await EnvVar.get('KEY')
    })

    it('should signed fetch the zone storage server', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: 'https://storage.decentraland.zone/env/KEY' })
    })

    it('should resolve with the value', () => {
      expect(value).toBe('v')
    })
  })

  describe('when scene storage sets, gets and deletes a key', () => {
    beforeEach(async () => {
      mockRequest
        .mockResolvedValueOnce(engineResponse(204))
        .mockResolvedValueOnce(engineResponse(200, '{"value":{"n":1}}'))
        .mockResolvedValueOnce(engineResponse(204))
      const { createSceneStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/scene')
      const { createStorageConfig } = await import('../../../packages/@dcl/sdk/src/server/storage/constants')
      const storage = createSceneStorage(createStorageConfig())
      await storage.set('a/b', { n: 1 })
      await storage.get('a/b', { fresh: true })
      await storage.delete('a/b')
    })

    it('should send the PUT, GET and DELETE to the encoded /values path', () => {
      expect(mockRequest.mock.calls.map(([req]) => [req.method, req.path])).toEqual([
        ['PUT', '/values/a%2Fb'],
        ['GET', '/values/a%2Fb'],
        ['DELETE', '/values/a%2Fb']
      ])
    })

    it('should send the PUT body as JSON with its content type', () => {
      expect([sentBody(0), mockRequest.mock.calls[0][0].contentType]).toEqual(['{"value":{"n":1}}', 'application/json'])
    })
  })

  describe('when player storage lists values with a prefix', () => {
    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(200, '{"data":[{"key":"p1","value":1}]}'))
      const { createPlayerStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/player')
      const { createStorageConfig } = await import('../../../packages/@dcl/sdk/src/server/storage/constants')
      const storage = createPlayerStorage(createStorageConfig())
      await storage.getValues('0x1234567890123456789012345678901234567890', { prefix: 'p 1', limit: 5 })
    })

    it('should send the player values path and the query', () => {
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'GET',
          path: '/players/0x1234567890123456789012345678901234567890/values',
          query: 'prefix=p%201&limit=5'
        })
      )
    })
  })
})
