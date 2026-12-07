import type { SceneStorageRequest, SceneStorageResponse } from '~system/SceneStorage'
import { decodeUtf8, encodeUtf8 } from '../internal/utf8'
import { errorMessage } from './storage/error-message'
import { getStorageServerUrl, isPreviewRealm } from './storage-url'
import type { FetchResult } from './utils'
import { handleFetchResponse, wrapSignedFetch } from './utils'

declare let require: any

type SceneStorageModule = {
  request(body: SceneStorageRequest): Promise<SceneStorageResponse>
}

// SceneStorageError values. Only types come from `~system/SceneStorage`: a value import
// would load the module eagerly, and engines without it throw when it is required.
const SceneStorageError: Record<string, number> = {
  SSE_UNAVAILABLE: 0,
  SSE_INVALID_REQUEST: 1,
  SSE_RATE_LIMITED: 2,
  SSE_NETWORK: 3
}

// The host's answer when the guest knows the module but this engine does not serve it
const NOT_IMPLEMENTED = 'is not implemented by this host'

/**
 * A request to the storage service, by route path rather than URL.
 * @internal
 */
export type StorageRequest = {
  method: 'GET' | 'PUT' | 'DELETE'
  /** Route path with its segments already encoded, e.g. `/values/${encodeURIComponent(key)}` */
  path: string
  /** Query string without the leading '?'; empty or absent for none */
  query?: string
  body?: string
  contentType?: string
}

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Payload Too Large',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout'
}

const ENGINE_ERROR_MESSAGE: Record<number, string> = {
  [SceneStorageError.SSE_INVALID_REQUEST]: 'storage request rejected by the engine as invalid',
  [SceneStorageError.SSE_RATE_LIMITED]: 'too many storage requests in flight',
  [SceneStorageError.SSE_NETWORK]: 'storage service could not be reached'
}

// undefined: not loaded yet; null: this engine does not offer it
let sceneStorage: SceneStorageModule | null | undefined

function loadSceneStorage(): SceneStorageModule | null {
  if (sceneStorage !== undefined) return sceneStorage
  try {
    // Throws on engines without the module: "Cannot find module" (QuickJS) or
    // "invalid module request" (V8)
    const module = require('~system/SceneStorage')
    sceneStorage = typeof module?.request === 'function' ? (module as SceneStorageModule) : null
  } catch {
    sceneStorage = null
  }
  return sceneStorage
}

function engineErrorCode(error: unknown): number | undefined {
  if (error === undefined || error === null) return undefined
  if (typeof error === 'string') return SceneStorageError[error] ?? -1
  return typeof error === 'number' ? error : -1
}

// undefined means the engine cannot serve this request and the URL path must be used
async function requestThroughEngine<T>(
  engine: SceneStorageModule,
  request: StorageRequest
): Promise<FetchResult<T> | undefined> {
  const label = `SceneStorage ${request.method} ${request.path}`
  let response: SceneStorageResponse | undefined
  try {
    response = await engine.request({
      method: request.method,
      path: request.path,
      query: request.query || undefined,
      body: request.body !== undefined ? encodeUtf8(request.body) : undefined,
      contentType: request.contentType
    })
  } catch (error) {
    const message = errorMessage(error, 'SceneStorage request failed')
    if (message.includes(NOT_IMPLEMENTED)) {
      sceneStorage = null
      return undefined
    }
    console.error(`Error in ${label}`, { error })
    return [message, null, undefined]
  }

  const code = engineErrorCode(response?.error)
  // Not a server, or no storage delegation (yet) for this scene: not memoized.
  if (code === SceneStorageError.SSE_UNAVAILABLE) return undefined
  if (code !== undefined) {
    const message = ENGINE_ERROR_MESSAGE[code] ?? `storage request failed with engine error ${code}`
    console.error(`Error in ${label}: ${message}`)
    return [message, null, undefined]
  }

  const status = response?.status
  if (typeof status !== 'number') {
    console.error(`Error in ${label}: no status`)
    return ['SceneStorage returned no status', null, undefined]
  }

  return handleFetchResponse<T>(label, {
    ok: status >= 200 && status < 300,
    status,
    statusText: STATUS_TEXT[status] ?? '',
    body: response?.body ? decodeUtf8(response.body) : ''
  })
}

/**
 * Sends a storage request through `~system/SceneStorage` when the engine offers it, or
 * else as a signed fetch to the storage server URL. Preview always uses the URL (the
 * local preview server).
 *
 * Request failures resolve to an error tuple, as wrapSignedFetch does; the promise
 * rejects only when the realm (and so the storage URL) cannot be resolved.
 *
 * @internal
 */
export async function storageRequest<T = unknown>(request: StorageRequest): Promise<FetchResult<T>> {
  const engine = loadSceneStorage()
  if (engine && !(await isPreviewRealm())) {
    const result = await requestThroughEngine<T>(engine, request)
    if (result) return result
  }

  const baseUrl = await getStorageServerUrl()
  const url = request.query ? `${baseUrl}${request.path}?${request.query}` : `${baseUrl}${request.path}`

  if (request.method === 'GET' && request.body === undefined) {
    return wrapSignedFetch<T>({ url })
  }

  return wrapSignedFetch<T>({
    url,
    init: {
      method: request.method,
      headers: request.contentType ? { 'content-type': request.contentType } : {},
      ...(request.body !== undefined ? { body: request.body } : {})
    }
  })
}
