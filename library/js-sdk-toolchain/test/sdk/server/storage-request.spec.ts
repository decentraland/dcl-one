/**
 * Tests for the storage operations: they call `~system/SceneStorage`'s typed
 * operation when the engine offers it, else its `request` when the engine offers
 * that, else a signed fetch to the storage server URL.
 */
import type { FetchResult } from '../../../packages/@dcl/sdk/src/server/utils'
import type { GetValuesResult } from '../../../packages/@dcl/sdk/src/server/storage/constants'

type Operations = typeof import('../../../packages/@dcl/sdk/src/server/storage-request')

const mockGetRealm = jest.fn()
const mockSignedFetch = jest.fn()
const mockGetValue = jest.fn()
const mockSetValue = jest.fn()
const mockDeleteValue = jest.fn()
const mockListValues = jest.fn()
const mockGetEnv = jest.fn()

jest.mock('~system/Runtime', () => ({ getRealm: (req: unknown) => mockGetRealm(req) }), { virtual: true })
jest.mock('~system/SignedFetch', () => ({ signedFetch: (req: unknown) => mockSignedFetch(req) }), { virtual: true })
jest.mock('../../../packages/@dcl/sdk/src/network', () => ({ isServer: () => true }))

const PLAYER = '0x1234567890123456789012345678901234567890'
const STORAGE_URL = 'https://storage.decentraland.org'

function withSceneStorage(): void {
  jest.doMock(
    '~system/SceneStorage',
    () => ({
      getValue: (req: unknown) => mockGetValue(req),
      setValue: (req: unknown) => mockSetValue(req),
      deleteValue: (req: unknown) => mockDeleteValue(req),
      listValues: (req: unknown) => mockListValues(req),
      getEnv: (req: unknown) => mockGetEnv(req)
    }),
    { virtual: true }
  )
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

async function loadOperations(): Promise<Operations> {
  return import('../../../packages/@dcl/sdk/src/server/storage-request')
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function engineResponse(status: number, body?: string): { status: number; body?: Uint8Array } {
  return { status, body: body === undefined ? undefined : encoder.encode(body) }
}

function sentBody(mock: jest.Mock): string {
  return decoder.decode(mock.mock.calls[0][0].body)
}

function engineMocks(): jest.Mock[] {
  return [mockGetValue, mockSetValue, mockDeleteValue, mockListValues, mockGetEnv]
}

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
  let operations: Operations

  beforeEach(async () => {
    withSceneStorage()
    operations = await loadOperations()
  })

  describe('and getValue finds a scene value', () => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ valueJson: '{"n":1}' })
      result = await operations.getValue('a/b')
    })

    it('should send the raw key and no player', () => {
      expect(mockGetValue).toHaveBeenCalledWith({ key: 'a/b', player: undefined })
    })

    it('should resolve with the parsed value in the { value } shape and a 200', () => {
      expect(result).toEqual([null, { value: { n: 1 } }, 200])
    })

    it('should not use signedFetch', () => {
      expect(mockSignedFetch).not.toHaveBeenCalled()
    })
  })

  describe('and getValue reads player storage', () => {
    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ valueJson: '1' })
      await operations.getValue('k', { player: PLAYER })
    })

    it('should send the player address as given', () => {
      expect(mockGetValue).toHaveBeenCalledWith({ key: 'k', player: PLAYER })
    })
  })

  describe('and getValue answers with no value and no failure', () => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({})
      result = await operations.getValue('k')
    })

    it('should resolve with the 404 error a signed fetch gives', () => {
      expect(result).toEqual(['404 Not Found', null, 404])
    })

    it('should not log an error', () => {
      expect(console.error).not.toHaveBeenCalled()
    })
  })

  describe('and getValue answers with a value that is not JSON', () => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ valueJson: '{oops' })
      result = await operations.getValue('k')
    })

    it('should resolve with the parse error a signed fetch gives', () => {
      expect(result).toEqual(['Failed to parse response', null, 200])
    })
  })

  describe('and setValue stores a value', () => {
    let body: string
    let result: FetchResult<unknown>

    beforeEach(async () => {
      const { serializeStorageValue } = await import('../../../packages/@dcl/sdk/src/server/storage/serialize')
      body = serializeStorageValue({ text: 'ñ }"', list: [1, null] }, 'test')
      mockSetValue.mockResolvedValueOnce({})
      result = await operations.setValue('k', body, { player: PLAYER })
    })

    it('should send the JSON of the value alone, not the { value } envelope', () => {
      expect(JSON.parse(mockSetValue.mock.calls[0][0].valueJson)).toEqual({ text: 'ñ }"', list: [1, null] })
    })

    it('should send value JSON that the envelope wraps unchanged', () => {
      expect(`{"value":${mockSetValue.mock.calls[0][0].valueJson}}`).toBe(body)
    })

    it('should send the key and the player', () => {
      expect(mockSetValue).toHaveBeenCalledWith(expect.objectContaining({ key: 'k', player: PLAYER }))
    })

    it('should resolve as a successful write', () => {
      expect(result).toEqual([null, {}, 204])
    })
  })

  describe('and deleteValue removes a scene value', () => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockDeleteValue.mockResolvedValueOnce({})
      result = await operations.deleteValue('k')
    })

    it('should send the key and no player', () => {
      expect(mockDeleteValue).toHaveBeenCalledWith({ key: 'k', player: undefined })
    })

    it('should resolve as a successful write', () => {
      expect(result).toEqual([null, {}, 204])
    })
  })

  describe('and deleteValue fails with the service status 404', () => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockDeleteValue.mockResolvedValueOnce({ failure: { error: 4, status: 404 } })
      result = await operations.deleteValue('k')
    })

    it('should resolve with the 404 error a signed fetch gives', () => {
      expect(result).toEqual(['404 Not Found', null, 404])
    })
  })

  describe('and listValues is given a prefix, limit and offset', () => {
    let result: FetchResult<GetValuesResult>

    beforeEach(async () => {
      mockListValues.mockResolvedValueOnce({
        values: [
          { key: 'p/1', valueJson: '"a"' },
          { key: 'p/2', valueJson: '{"n":2}' }
        ],
        offset: 10,
        total: 12
      })
      result = await operations.listValues({ prefix: 'p/', limit: 5, offset: 10, player: PLAYER })
    })

    it('should send them unencoded with the player', () => {
      expect(mockListValues).toHaveBeenCalledWith({ prefix: 'p/', limit: 5, offset: 10, player: PLAYER })
    })

    it('should resolve with the { data, pagination } shape of the storage service', () => {
      expect(result).toEqual([
        null,
        {
          data: [
            { key: 'p/1', value: 'a' },
            { key: 'p/2', value: { n: 2 } }
          ],
          pagination: { offset: 10, total: 12 }
        },
        200
      ])
    })
  })

  describe('and listValues is given an empty prefix and zero limit and offset', () => {
    beforeEach(async () => {
      mockListValues.mockResolvedValueOnce({ values: [], offset: 0, total: 0 })
      await operations.listValues({ prefix: '', limit: 0, offset: 0 })
    })

    it('should leave them out, as the URL query does', () => {
      expect(mockListValues).toHaveBeenCalledWith({
        prefix: undefined,
        limit: undefined,
        offset: undefined,
        player: undefined
      })
    })
  })

  describe('and listValues answers with no values field', () => {
    let result: FetchResult<GetValuesResult>

    beforeEach(async () => {
      mockListValues.mockResolvedValueOnce({ offset: 0, total: 0 })
      result = await operations.listValues()
    })

    it('should resolve with an empty page', () => {
      expect(result).toEqual([null, { data: [], pagination: { offset: 0, total: 0 } }, 200])
    })
  })

  describe('and listValues is given a limit that is not a whole number', () => {
    let result: FetchResult<GetValuesResult>

    beforeEach(async () => {
      result = await operations.listValues({ limit: 1.5 })
    })

    it('should resolve with an error and no status', () => {
      expect(result).toEqual(['limit and offset must be whole numbers from 0 to 4294967295', null, undefined])
    })

    it('should not call the engine', () => {
      expect(mockListValues).not.toHaveBeenCalled()
    })
  })

  describe('and getEnv finds the variable', () => {
    let result: FetchResult<{ value: string }>

    beforeEach(async () => {
      mockGetEnv.mockResolvedValueOnce({ value: 'secret-value' })
      result = await operations.getEnv('API KEY')
    })

    it('should send the raw key', () => {
      expect(mockGetEnv).toHaveBeenCalledWith({ key: 'API KEY' })
    })

    it('should resolve with the value in the { value } shape', () => {
      expect(result).toEqual([null, { value: 'secret-value' }, 200])
    })
  })

  describe('and getEnv answers with no value', () => {
    let result: FetchResult<{ value: string }>

    beforeEach(async () => {
      mockGetEnv.mockResolvedValueOnce({})
      result = await operations.getEnv('KEY')
    })

    it('should resolve with the 404 error a signed fetch gives', () => {
      expect(result).toEqual(['404 Not Found', null, 404])
    })
  })

  describe.each([
    [2, 429, '429 Too Many Requests'],
    [4, 500, '500 Internal Server Error'],
    [4, 418, '418']
  ])('and the engine fails with error %s and status %s', (error, status, message) => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ failure: { error, status, message: 'from engine' } })
      result = await operations.getValue('k')
    })

    it('should resolve with the status error a failed signed fetch gives', () => {
      expect(result).toEqual([message, null, status])
    })

    it('should not fall back to a signed fetch', () => {
      expect(mockSignedFetch).not.toHaveBeenCalled()
    })
  })

  describe.each([
    [1, 'storage request rejected by the engine as invalid'],
    [2, 'too many storage requests'],
    [3, 'storage service could not be reached'],
    [4, 'storage service answered with an error'],
    ['SSE_NETWORK', 'storage service could not be reached'],
    [9, 'storage request failed with engine error 9']
  ])('and the engine fails with error %s and no status', (error, message) => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockSetValue.mockResolvedValueOnce({ failure: { error } })
      result = await operations.setValue('k', '{"value":1}')
    })

    it('should resolve with the error and no status', () => {
      expect(result).toEqual([message, null, undefined])
    })

    it('should not fall back to a signed fetch', () => {
      expect(mockSignedFetch).not.toHaveBeenCalled()
    })
  })

  describe.each([
    ['as a number', { error: 0 }],
    ['by name', { error: 'SSE_UNAVAILABLE' }],
    ['with the error left out', {}]
  ])('and the engine answers SSE_UNAVAILABLE %s', (_, failure) => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockGetValue.mockResolvedValue({ failure })
      await operations.getValue('k')
      result = await operations.getValue('k')
    })

    it('should fall back to a signed fetch to the storage server URL', () => {
      expect(mockSignedFetch).toHaveBeenLastCalledWith({ url: `${STORAGE_URL}/values/k` })
    })

    it('should resolve with the signed fetch response', () => {
      expect(result).toEqual([null, { value: 'from-url' }, 200])
    })

    it('should ask the engine again on the next call', () => {
      expect(mockGetValue).toHaveBeenCalledTimes(2)
    })
  })

  describe('and a call rejects with "not implemented by this host"', () => {
    let result: FetchResult<{ value: string }>

    beforeEach(async () => {
      mockGetEnv.mockRejectedValue(new Error('SceneStorage/GetEnv is not implemented by this host'))
      await operations.getEnv('KEY')
      result = await operations.getEnv('KEY')
    })

    it('should fall back to a signed fetch', () => {
      expect(result).toEqual([null, { value: 'from-url' }, 200])
    })

    it('should not ask the engine again', () => {
      expect(mockGetEnv).toHaveBeenCalledTimes(1)
    })
  })

  describe('and a call rejects for another reason', () => {
    let first: FetchResult<unknown>
    let second: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockGetValue.mockRejectedValueOnce(new Error('channel closed')).mockResolvedValueOnce({ valueJson: '"v"' })
      first = await operations.getValue('k')
      second = await operations.getValue('k')
    })

    it('should resolve the failed call with the error and no status', () => {
      expect(first).toEqual(['channel closed', null, undefined])
    })

    it('should use the engine again for the next call', () => {
      expect(second).toEqual([null, { value: 'v' }, 200])
    })

    it('should not fall back to a signed fetch', () => {
      expect(mockSignedFetch).not.toHaveBeenCalled()
    })
  })

  describe('and the scene runs in preview', () => {
    beforeEach(async () => {
      mockGetRealm.mockResolvedValue({ realmInfo: { isPreview: true, baseUrl: 'http://localhost:8000' } })
      await operations.getValue('k', { player: PLAYER })
      await operations.listValues({ prefix: 'p' })
      await operations.getEnv('KEY')
    })

    it('should not call the engine', () => {
      expect(engineMocks().some((mock) => mock.mock.calls.length > 0)).toBe(false)
    })

    it('should fetch from the local preview server', () => {
      expect(mockSignedFetch.mock.calls.map(([req]) => req.url)).toEqual([
        `http://localhost:8000/players/${PLAYER}/values/k`,
        'http://localhost:8000/values?prefix=p',
        'http://localhost:8000/env/KEY'
      ])
    })
  })
})

describe('when the engine does not have ~system/SceneStorage', () => {
  let operations: Operations

  beforeEach(async () => {
    withoutSceneStorage()
    operations = await loadOperations()
  })

  describe('and getValue reads a scene key', () => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      result = await operations.getValue('a/b')
    })

    it('should signed fetch the encoded /values path', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: `${STORAGE_URL}/values/a%2Fb` })
    })

    it('should resolve with the signed fetch response', () => {
      expect(result).toEqual([null, { value: 'from-url' }, 200])
    })
  })

  describe('and getValue reads a player key', () => {
    beforeEach(async () => {
      await operations.getValue('a b', { player: PLAYER })
    })

    it('should signed fetch the encoded /players path', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: `${STORAGE_URL}/players/${PLAYER}/values/a%20b` })
    })
  })

  describe('and setValue stores a value', () => {
    beforeEach(async () => {
      await operations.setValue('k', '{"value":1}')
    })

    it('should signed fetch a PUT with the { value } envelope as a JSON body', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({
        url: `${STORAGE_URL}/values/k`,
        init: { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"value":1}' }
      })
    })
  })

  describe('and deleteValue removes a player value', () => {
    beforeEach(async () => {
      await operations.deleteValue('k', { player: PLAYER })
    })

    it('should signed fetch a DELETE with no headers or body', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({
        url: `${STORAGE_URL}/players/${PLAYER}/values/k`,
        init: { method: 'DELETE', headers: {} }
      })
    })
  })

  describe('and deleteValue gets a 404', () => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockSignedFetch.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found', body: '' })
      result = await operations.deleteValue('k')
    })

    it('should resolve with the 404 error', () => {
      expect(result).toEqual(['404 Not Found', null, 404])
    })
  })

  describe('and listValues is given a prefix, limit and offset', () => {
    beforeEach(async () => {
      mockSignedFetch.mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', body: '{"data":[]}' })
      await operations.listValues({ prefix: 'p 1', limit: 5, offset: 10, player: PLAYER })
    })

    it('should signed fetch the values path with the encoded query', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({
        url: `${STORAGE_URL}/players/${PLAYER}/values?prefix=p%201&limit=5&offset=10`
      })
    })
  })

  describe('and listValues is given no options', () => {
    beforeEach(async () => {
      mockSignedFetch.mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', body: '{"data":[]}' })
      await operations.listValues()
    })

    it('should signed fetch the values path with no query', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: `${STORAGE_URL}/values` })
    })
  })

  describe('and getEnv reads a variable', () => {
    beforeEach(async () => {
      await operations.getEnv('API KEY')
    })

    it('should signed fetch the encoded /env path', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: `${STORAGE_URL}/env/API%20KEY` })
    })
  })

  describe('and the realm cannot be resolved', () => {
    beforeEach(() => {
      mockGetRealm.mockRejectedValueOnce(new Error('realm down'))
    })

    it('should reject with the realm error', async () => {
      await expect(operations.getValue('k')).rejects.toThrow('realm down')
    })
  })
})

describe('when the V8 runtime rejects the module request', () => {
  beforeEach(async () => {
    withoutSceneStorage('invalid module request `~system/SceneStorage`')
    const operations = await loadOperations()
    await operations.getValue('k')
  })

  it('should fall back to a signed fetch', () => {
    expect(mockSignedFetch).toHaveBeenCalledWith({ url: `${STORAGE_URL}/values/k` })
  })
})

describe('when the engine offers only SceneStorage.request', () => {
  let operations: Operations
  let mockRequest: jest.Mock

  beforeEach(async () => {
    mockRequest = jest.fn()
    jest.doMock('~system/SceneStorage', () => ({ request: mockRequest }), { virtual: true })
    operations = await loadOperations()
  })

  describe('and getValue reads a player key', () => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(200, '{"value":"stored"}'))
      result = await operations.getValue('a/b', { player: PLAYER })
    })

    it('should send a GET to the encoded path with no query, body or content type', () => {
      expect(mockRequest).toHaveBeenCalledWith({
        method: 'GET',
        path: `/players/${PLAYER}/values/a%2Fb`,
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

  describe('and setValue stores a value', () => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(204))
      result = await operations.setValue('k', '{"value":"ñ"}')
    })

    it('should send a PUT with the JSON content type', () => {
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'PUT', path: '/values/k', contentType: 'application/json' })
      )
    })

    it('should send the { value } envelope as UTF-8 bytes', () => {
      expect(sentBody(mockRequest)).toBe('{"value":"ñ"}')
    })

    it('should resolve with an empty object for an empty 2xx body', () => {
      expect(result).toEqual([null, {}, 204])
    })
  })

  describe('and deleteValue gets a 404', () => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(404, '{"error":"not found"}'))
      result = await operations.deleteValue('k')
    })

    it('should send a DELETE with no body', () => {
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'DELETE', path: '/values/k', body: undefined })
      )
    })

    it('should resolve with the 404 error a failed signed fetch gives', () => {
      expect(result).toEqual(['404 Not Found', null, 404])
    })
  })

  describe('and listValues is given a prefix, limit and offset', () => {
    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(200, '{"data":[]}'))
      await operations.listValues({ prefix: 'p 1', limit: 5, offset: 10 })
    })

    it('should send the query as the URL would carry it', () => {
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', path: '/values', query: 'prefix=p%201&limit=5&offset=10' })
      )
    })
  })

  describe('and listValues is given no options', () => {
    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(200, '{"data":[]}'))
      await operations.listValues()
    })

    it('should leave the query out', () => {
      expect(mockRequest.mock.calls[0][0].query).toBeUndefined()
    })
  })

  describe('and getEnv reads a variable', () => {
    let result: FetchResult<{ value: string }>

    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(200, '{"value":"v"}'))
      result = await operations.getEnv('API KEY')
    })

    it('should send a GET to the encoded /env path', () => {
      expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', path: '/env/API%20KEY' }))
    })

    it('should resolve with the variable', () => {
      expect(result).toEqual([null, { value: 'v' }, 200])
    })
  })

  describe.each([
    ['as a number', { error: 0 }],
    ['by name', { error: 'SSE_UNAVAILABLE' }]
  ])('and the engine answers SSE_UNAVAILABLE %s', (_, response) => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockRequest.mockResolvedValue(response)
      await operations.getValue('k')
      result = await operations.getValue('k')
    })

    it('should fall back to a signed fetch to the storage server URL', () => {
      expect(mockSignedFetch).toHaveBeenLastCalledWith({ url: `${STORAGE_URL}/values/k` })
    })

    it('should resolve with the signed fetch response', () => {
      expect(result).toEqual([null, { value: 'from-url' }, 200])
    })

    it('should ask the engine again on the next call', () => {
      expect(mockRequest).toHaveBeenCalledTimes(2)
    })
  })

  describe.each([
    [1, 'storage request rejected by the engine as invalid'],
    [2, 'too many storage requests'],
    [3, 'storage service could not be reached']
  ])('and the engine answers error %s', (error, message) => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce({ error })
      result = await operations.getValue('k')
    })

    it('should resolve with the error and no status', () => {
      expect(result).toEqual([message, null, undefined])
    })

    it('should not fall back to a signed fetch', () => {
      expect(mockSignedFetch).not.toHaveBeenCalled()
    })
  })

  describe('and the engine answers no status', () => {
    let result: FetchResult<unknown>

    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce({})
      result = await operations.getValue('k')
    })

    it('should resolve with an error and no status', () => {
      expect(result).toEqual(['SceneStorage returned no status', null, undefined])
    })
  })

  describe('and the call rejects with "not implemented by this host"', () => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockRequest.mockRejectedValue(new Error('SceneStorage/Request is not implemented by this host'))
      await operations.getValue('k')
      result = await operations.getValue('k')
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
    let second: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockRequest
        .mockRejectedValueOnce(new Error('channel closed'))
        .mockResolvedValueOnce(engineResponse(200, '{"value":"stored"}'))
      first = await operations.getValue('k')
      second = await operations.getValue('k')
    })

    it('should resolve the failed call with the error and no status', () => {
      expect(first).toEqual(['channel closed', null, undefined])
    })

    it('should use the engine again for the next call', () => {
      expect(second).toEqual([null, { value: 'stored' }, 200])
    })

    it('should not fall back to a signed fetch', () => {
      expect(mockSignedFetch).not.toHaveBeenCalled()
    })
  })

  describe('and the scene runs in preview', () => {
    beforeEach(async () => {
      mockGetRealm.mockResolvedValue({ realmInfo: { isPreview: true, baseUrl: 'http://localhost:8000' } })
      await operations.getValue('k')
    })

    it('should not call the engine', () => {
      expect(mockRequest).not.toHaveBeenCalled()
    })

    it('should fetch from the local preview server', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: 'http://localhost:8000/values/k' })
    })
  })
})

describe('when the engine offers the typed operations and SceneStorage.request', () => {
  let operations: Operations
  let mockRequest: jest.Mock

  beforeEach(async () => {
    mockRequest = jest.fn()
    jest.doMock(
      '~system/SceneStorage',
      () => ({
        request: (req: unknown) => mockRequest(req),
        getValue: (req: unknown) => mockGetValue(req),
        getEnv: (req: unknown) => mockGetEnv(req)
      }),
      { virtual: true }
    )
    operations = await loadOperations()
  })

  describe('and getValue finds a value', () => {
    let result: FetchResult<{ value: unknown }>

    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ valueJson: '1' })
      result = await operations.getValue('k')
    })

    it('should use the typed operation', () => {
      expect(result).toEqual([null, { value: 1 }, 200])
    })

    it('should not call request', () => {
      expect(mockRequest).not.toHaveBeenCalled()
    })
  })

  describe('and the typed operation answers SSE_UNAVAILABLE', () => {
    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ failure: { error: 0 } })
      await operations.getValue('k')
    })

    it('should not call request', () => {
      expect(mockRequest).not.toHaveBeenCalled()
    })

    it('should fall back to a signed fetch', () => {
      expect(mockSignedFetch).toHaveBeenCalledWith({ url: `${STORAGE_URL}/values/k` })
    })
  })

  describe('and the typed operation rejects with "not implemented by this host"', () => {
    let result: FetchResult<{ value: string }>

    beforeEach(async () => {
      mockGetEnv.mockRejectedValue(new Error('SceneStorage/GetEnv is not implemented by this host'))
      mockRequest.mockResolvedValue(engineResponse(200, '{"value":"v"}'))
      await operations.getEnv('KEY')
      result = await operations.getEnv('KEY')
    })

    it('should send the operation through request', () => {
      expect(result).toEqual([null, { value: 'v' }, 200])
    })

    it('should not ask for the typed operation again', () => {
      expect(mockGetEnv).toHaveBeenCalledTimes(1)
    })

    it('should call request for each call', () => {
      expect(mockRequest).toHaveBeenCalledTimes(2)
    })
  })

  describe('and the typed operation and request both reject with "not implemented by this host"', () => {
    let result: FetchResult<{ value: string }>

    beforeEach(async () => {
      mockGetEnv.mockRejectedValue(new Error('SceneStorage/GetEnv is not implemented by this host'))
      mockRequest.mockRejectedValue(new Error('SceneStorage/Request is not implemented by this host'))
      await operations.getEnv('KEY')
      result = await operations.getEnv('KEY')
    })

    it('should resolve with the signed fetch response', () => {
      expect(result).toEqual([null, { value: 'from-url' }, 200])
    })

    it('should not ask for the typed operation again', () => {
      expect(mockGetEnv).toHaveBeenCalledTimes(1)
    })

    it('should not ask for request again', () => {
      expect(mockRequest).toHaveBeenCalledTimes(1)
    })
  })

  describe('and the typed operation is not implemented and request answers SSE_UNAVAILABLE', () => {
    let result: FetchResult<{ value: string }>

    beforeEach(async () => {
      mockGetEnv.mockRejectedValue(new Error('SceneStorage/GetEnv is not implemented by this host'))
      mockRequest.mockResolvedValue({ error: 0 })
      await operations.getEnv('KEY')
      result = await operations.getEnv('KEY')
    })

    it('should resolve with the signed fetch response', () => {
      expect(result).toEqual([null, { value: 'from-url' }, 200])
    })

    it('should ask request again on the next call', () => {
      expect(mockRequest).toHaveBeenCalledTimes(2)
    })
  })

  describe('and the module lacks the typed operation', () => {
    beforeEach(async () => {
      mockRequest.mockResolvedValueOnce(engineResponse(204))
      await operations.deleteValue('k')
    })

    it('should send the operation through request', () => {
      expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'DELETE', path: '/values/k' }))
    })

    it('should not use signedFetch', () => {
      expect(mockSignedFetch).not.toHaveBeenCalled()
    })
  })
})

describe('when the storage modules run over ~system/SceneStorage', () => {
  beforeEach(() => {
    withSceneStorage()
  })

  describe('and EnvVar.get reads a variable', () => {
    let value: string

    beforeEach(async () => {
      mockGetEnv.mockResolvedValueOnce({ value: 'secret-value' })
      const { EnvVar } = await import('../../../packages/@dcl/sdk/src/server/env-var')
      value = await EnvVar.get('API KEY')
    })

    it('should resolve with the value', () => {
      expect(value).toBe('secret-value')
    })
  })

  describe('and EnvVar.get reads a variable that is not set', () => {
    let value: string

    beforeEach(async () => {
      mockGetEnv.mockResolvedValueOnce({})
      const { EnvVar } = await import('../../../packages/@dcl/sdk/src/server/env-var')
      value = await EnvVar.get('KEY')
    })

    it('should resolve with an empty string', () => {
      expect(value).toBe('')
    })
  })

  describe('and scene storage sets, gets and deletes a key', () => {
    let read: unknown
    let deleted: boolean

    beforeEach(async () => {
      mockSetValue.mockResolvedValueOnce({})
      mockGetValue.mockResolvedValueOnce({ valueJson: '{"n":1}' })
      mockDeleteValue.mockResolvedValueOnce({})
      const { createSceneStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/scene')
      const storage = createSceneStorage()
      await storage.set('a/b', { n: 1 })
      read = await storage.get('a/b', { fresh: true })
      deleted = await storage.delete('a/b')
    })

    it('should send the value JSON alone to setValue', () => {
      expect(mockSetValue).toHaveBeenCalledWith({ key: 'a/b', valueJson: '{"n":1}', player: undefined })
    })

    it('should read the value back', () => {
      expect(read).toEqual({ n: 1 })
    })

    it('should report the delete as applied', () => {
      expect(deleted).toBe(true)
    })
  })

  describe('and scene storage sets a value it read unchanged', () => {
    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ valueJson: '{"n":1}' })
      const { createSceneStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/scene')
      const storage = createSceneStorage()
      await storage.get('k')
      await storage.set('k', { n: 1 })
    })

    it('should skip the write', () => {
      expect(mockSetValue).not.toHaveBeenCalled()
    })
  })

  describe('and scene storage reads a key that is not found', () => {
    let read: unknown

    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({})
      const { createSceneStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/scene')
      read = await createSceneStorage().get('k')
    })

    it('should resolve with null', () => {
      expect(read).toBeNull()
    })
  })

  describe('and scene storage reads a key while the service fails', () => {
    let read: Promise<unknown>

    beforeEach(async () => {
      mockGetValue.mockResolvedValueOnce({ failure: { error: 4, status: 503 } })
      const { createSceneStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/scene')
      read = createSceneStorage().get('k')
    })

    it('should reject with the status in the message', async () => {
      await expect(read).rejects.toThrow("Failed to get storage value 'k': 503 Service Unavailable")
    })
  })

  describe('and player storage deletes a key that is not found', () => {
    let deleted: boolean

    beforeEach(async () => {
      mockDeleteValue.mockResolvedValueOnce({ failure: { error: 4, status: 404 } })
      const { createPlayerStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/player')
      deleted = await createPlayerStorage().delete(PLAYER, 'k')
    })

    it('should send the player address', () => {
      expect(mockDeleteValue).toHaveBeenCalledWith({ key: 'k', player: PLAYER })
    })

    it('should resolve with false', () => {
      expect(deleted).toBe(false)
    })
  })

  describe('and player storage sets a value while the engine is rate limited', () => {
    let stored: boolean

    beforeEach(async () => {
      mockSetValue.mockResolvedValueOnce({ failure: { error: 2, status: 429 } })
      const { createPlayerStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/player')
      stored = await createPlayerStorage().set(PLAYER, 'k', 'v')
    })

    it('should resolve with false', () => {
      expect(stored).toBe(false)
    })
  })

  describe('and player storage lists values', () => {
    let page: GetValuesResult

    beforeEach(async () => {
      mockListValues.mockResolvedValueOnce({ values: [{ key: 'p1', valueJson: '1' }], offset: 5, total: 6 })
      const { createPlayerStorage } = await import('../../../packages/@dcl/sdk/src/server/storage/player')
      page = await createPlayerStorage().getValues(PLAYER, { prefix: 'p', limit: 1, offset: 5 })
    })

    it('should send the filters and the player address', () => {
      expect(mockListValues).toHaveBeenCalledWith({ prefix: 'p', limit: 1, offset: 5, player: PLAYER })
    })

    it('should resolve with the page and its pagination', () => {
      expect(page).toEqual({ data: [{ key: 'p1', value: 1 }], pagination: { offset: 5, total: 6 } })
    })
  })
})
