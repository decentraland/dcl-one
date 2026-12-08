import type {
  DeleteValueRequest,
  GetEnvRequest,
  GetEnvResponse,
  GetValueRequest,
  GetValueResponse,
  ListValuesRequest,
  ListValuesResponse,
  SceneStorageFailure,
  SceneStorageRequest,
  SceneStorageResponse,
  SetValueRequest,
  WriteValueResponse
} from '~system/SceneStorage'
import { decodeUtf8, encodeUtf8 } from '../internal/utf8'
import type { GetValuesResult } from './storage/constants'
import { errorMessage } from './storage/error-message'
import { getStorageServerUrl, isPreviewRealm } from './storage-url'
import type { FetchResult } from './utils'
import { handleFetchResponse, wrapSignedFetch } from './utils'

declare let require: any

type SceneStorageModule = {
  request?(body: SceneStorageRequest): Promise<SceneStorageResponse>
  getValue?(body: GetValueRequest): Promise<GetValueResponse>
  setValue?(body: SetValueRequest): Promise<WriteValueResponse>
  deleteValue?(body: DeleteValueRequest): Promise<WriteValueResponse>
  listValues?(body: ListValuesRequest): Promise<ListValuesResponse>
  getEnv?(body: GetEnvRequest): Promise<GetEnvResponse>
}

type Method = keyof SceneStorageModule
type Body<K extends Method> = Parameters<NonNullable<SceneStorageModule[K]>>[0]

// SceneStorageError values. Only types come from `~system/SceneStorage`: a value import
// would load the module eagerly, and engines without it throw when it is required.
const SceneStorageError: Record<string, number> = {
  SSE_UNAVAILABLE: 0,
  SSE_INVALID_REQUEST: 1,
  SSE_RATE_LIMITED: 2,
  SSE_NETWORK: 3,
  SSE_SERVICE: 4
}

// The host's answer when the guest knows the module but this engine does not serve it
const NOT_IMPLEMENTED = 'is not implemented by this host'

// serializeStorageValue always writes the value inside this envelope
const ENVELOPE_START = '{"value":'

const MAX_UINT32 = 0xffffffff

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
  [SceneStorageError.SSE_RATE_LIMITED]: 'too many storage requests',
  [SceneStorageError.SSE_NETWORK]: 'storage service could not be reached',
  [SceneStorageError.SSE_SERVICE]: 'storage service answered with an error'
}

/**
 * Which storage an operation targets: the scene's, or a player's in this scene.
 * @internal
 */
export type StorageScope = {
  /** The player's address as the caller gave it; absent for scene storage */
  player?: string
}

/**
 * Filters and pagination for listing values. Falsy values are left out.
 * @internal
 */
export type ListValuesOptions = StorageScope & {
  prefix?: string
  limit?: number
  offset?: number
}

// A request to the storage service by route path: what `request` and the URL fallback send
type StorageRequest = {
  method: 'GET' | 'PUT' | 'DELETE'
  /** Route path with its segments already encoded */
  path: string
  /** Query string without the leading '?'; empty or absent for none */
  query?: string
  body?: string
  contentType?: string
}

// undefined: not loaded yet; null: this engine does not offer it
let sceneStorage: SceneStorageModule | null | undefined

// Methods the host answered as not implemented
const notImplemented = new Set<Method>()

function loadSceneStorage(): SceneStorageModule | null {
  if (sceneStorage !== undefined) return sceneStorage
  try {
    // Throws on engines without the module: "Cannot find module" (QuickJS) or
    // "invalid module request" (V8)
    const module = require('~system/SceneStorage')
    sceneStorage = module && typeof module === 'object' ? (module as SceneStorageModule) : null
  } catch {
    sceneStorage = null
  }
  return sceneStorage
}

// The engine function for a method, or undefined when the engine does not offer it here
async function engineCall(method: Method): Promise<((body: unknown) => Promise<unknown>) | undefined> {
  const engine = loadSceneStorage()
  const call = engine?.[method] as ((body: unknown) => Promise<unknown>) | undefined
  if (!engine || notImplemented.has(method) || typeof call !== 'function') return undefined
  if (await isPreviewRealm()) return undefined
  return (body) => call.call(engine, body)
}

function errorCode(error: unknown): number {
  if (error === undefined || error === null) return SceneStorageError.SSE_UNAVAILABLE
  if (typeof error === 'string') return SceneStorageError[error] ?? -1
  return typeof error === 'number' ? error : -1
}

// No storage here (not a server, or no delegation yet): use the URL
const UNAVAILABLE = Symbol('unavailable')
// The engine does not offer the method: try the next one
const NOT_OFFERED = Symbol('not offered')
type EngineResult<T> = FetchResult<T> | typeof UNAVAILABLE | typeof NOT_OFFERED
type Failed = [string, null, undefined]

// Calls `method` on the engine, if it offers it
async function invoke<Res>(label: string, method: Method, body: unknown): Promise<[Res] | Failed | typeof NOT_OFFERED> {
  const call = await engineCall(method)
  if (!call) return NOT_OFFERED
  try {
    return [(await call(body)) as Res]
  } catch (error) {
    const message = errorMessage(error, 'SceneStorage request failed')
    if (message.includes(NOT_IMPLEMENTED)) {
      notImplemented.add(method)
      return NOT_OFFERED
    }
    console.error(`Error in ${label}`, { error })
    return [message, null, undefined]
  }
}

// A typed operation through the engine
async function callEngine<K extends Exclude<Method, 'request'>, Res extends { failure?: SceneStorageFailure }, T>(
  label: string,
  method: K,
  body: Body<K>,
  read: (response: Res) => FetchResult<T>
): Promise<EngineResult<T>> {
  const called = await invoke<Res>(label, method, body)
  if (called === NOT_OFFERED || called.length === 3) return called
  const response = called[0]

  const failure = response?.failure
  if (failure) {
    const code = errorCode(failure.error)
    // Not a server, or no storage delegation (yet) for this scene: not memoized.
    if (code === SceneStorageError.SSE_UNAVAILABLE) return UNAVAILABLE
    const status = failure.status ?? undefined
    if (typeof status === 'number') {
      return handleFetchResponse<T>(label, { ok: false, status, statusText: STATUS_TEXT[status] ?? '', body: '' })
    }
    const message = ENGINE_ERROR_MESSAGE[code] ?? `storage request failed with engine error ${code}`
    console.error(`Error in ${label}: ${message}`, { failure })
    return [message, null, undefined]
  }

  return read(response)
}

// `request` through the engine, for engines without the typed operations
async function requestEngine<T>(request: StorageRequest): Promise<EngineResult<T>> {
  const label = `SceneStorage ${request.method} ${request.path}`
  const body: Body<'request'> = {
    method: request.method,
    path: request.path,
    query: request.query || undefined,
    body: request.body !== undefined ? encodeUtf8(request.body) : undefined,
    contentType: request.contentType
  }
  const called = await invoke<SceneStorageResponse | undefined>(label, 'request', body)
  if (called === NOT_OFFERED || called.length === 3) return called
  const response = called[0]

  const error = response?.error
  if (error !== undefined && error !== null) {
    const code = errorCode(error)
    // Not a server, or no storage delegation (yet) for this scene: not memoized.
    if (code === SceneStorageError.SSE_UNAVAILABLE) return UNAVAILABLE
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

// The typed operation if the engine offers it, else `request` if it offers that, else a
// signed fetch to the storage server URL
async function send<T>(typed: () => Promise<EngineResult<T>>, request: StorageRequest): Promise<FetchResult<T>> {
  if (loadSceneStorage()) {
    let result = await typed()
    if (result === NOT_OFFERED) result = await requestEngine<T>(request)
    if (result !== UNAVAILABLE && result !== NOT_OFFERED) return result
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

function notFound<T>(label: string): FetchResult<T> {
  return handleFetchResponse<T>(label, { ok: false, status: 404, statusText: STATUS_TEXT[404], body: '' })
}

function parseValue(label: string, valueJson: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(valueJson) }
  } catch {
    console.error(`Failed to parse response from ${label}`)
    return undefined
  }
}

function valuesPath(scope: StorageScope): string {
  return scope.player !== undefined ? `/players/${encodeURIComponent(scope.player)}/values` : '/values'
}

function valuePath(key: string, scope: StorageScope): string {
  return `${valuesPath(scope)}/${encodeURIComponent(key)}`
}

function label(operation: string, scope: StorageScope, key?: string): string {
  const player = scope.player !== undefined ? ` player ${scope.player}` : ''
  return `SceneStorage ${operation}${player}${key !== undefined ? ` '${key}'` : ''}`
}

/**
 * Reads one stored value. Not found resolves to the same 404 error a signed fetch gives.
 *
 * Every operation goes through `~system/SceneStorage`: its typed operation when the engine
 * offers it, else its `request` when the engine offers that, else a signed fetch to the
 * storage server URL. Preview always uses the URL (the local preview server). Failures
 * resolve to an error tuple, as wrapSignedFetch does; the promise rejects only when the realm
 * (and so the storage URL) cannot be resolved.
 * @internal
 */
export async function getValue<T = unknown>(key: string, scope: StorageScope = {}): Promise<FetchResult<{ value: T }>> {
  const where = label('GetValue', scope, key)
  return send(
    () =>
      callEngine(where, 'getValue', { key, player: scope.player }, (response: GetValueResponse) => {
        const valueJson = response?.valueJson ?? undefined
        if (valueJson === undefined) return notFound<{ value: T }>(where)
        const data = parseValue(where, valueJson)
        return data ? [null, data as { value: T }, 200] : ['Failed to parse response', null, 200]
      }),
    { method: 'GET', path: valuePath(key, scope) }
  )
}

/**
 * Stores a value. `body` is the `{ value }` envelope from serializeStorageValue; a typed
 * operation receives the value's JSON alone.
 * @internal
 */
export async function setValue(key: string, body: string, scope: StorageScope = {}): Promise<FetchResult<unknown>> {
  return send(
    async () => {
      if (!(await engineCall('setValue'))) return NOT_OFFERED
      const valueJson =
        body.startsWith(ENVELOPE_START) && body.endsWith('}')
          ? body.slice(ENVELOPE_START.length, -1)
          : JSON.stringify(JSON.parse(body).value)
      return callEngine(
        label('SetValue', scope, key),
        'setValue',
        { key, valueJson, player: scope.player },
        (_: WriteValueResponse): FetchResult<unknown> => [null, {}, 204]
      )
    },
    { method: 'PUT', path: valuePath(key, scope), body, contentType: 'application/json' }
  )
}

/**
 * Deletes a value. A missing key resolves to the same 404 error a signed fetch gives.
 * @internal
 */
export async function deleteValue(key: string, scope: StorageScope = {}): Promise<FetchResult<unknown>> {
  return send(
    () =>
      callEngine(
        label('DeleteValue', scope, key),
        'deleteValue',
        { key, player: scope.player },
        (_: WriteValueResponse): FetchResult<unknown> => [null, {}, 204]
      ),
    { method: 'DELETE', path: valuePath(key, scope) }
  )
}

/**
 * Lists stored values, with the `{ data, pagination }` shape of the storage service.
 * @internal
 */
export async function listValues(options: ListValuesOptions = {}): Promise<FetchResult<GetValuesResult>> {
  const { prefix, limit, offset, player } = options
  const scope = { player }
  const where = label('ListValues', scope)

  const parts: string[] = []
  if (!!prefix) {
    parts.push(`prefix=${encodeURIComponent(prefix)}`)
  }
  if (!!limit) {
    parts.push(`limit=${limit}`)
  }
  if (!!offset) {
    parts.push(`offset=${offset}`)
  }

  return send(
    async (): Promise<EngineResult<GetValuesResult>> => {
      if (!(await engineCall('listValues'))) return NOT_OFFERED
      const invalid = [limit, offset].some(
        (n) => !!n && (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_UINT32)
      )
      if (invalid) {
        const message = 'limit and offset must be whole numbers from 0 to 4294967295'
        console.error(`Error in ${where}: ${message}`, { limit, offset })
        return [message, null, undefined]
      }
      return callEngine(
        where,
        'listValues',
        { prefix: prefix || undefined, limit: limit || undefined, offset: offset || undefined, player },
        (response: ListValuesResponse): FetchResult<GetValuesResult> => {
          const data: GetValuesResult['data'] = []
          for (const entry of response?.values ?? []) {
            const parsed = parseValue(where, entry.valueJson)
            if (!parsed) return ['Failed to parse response', null, 200]
            data.push({ key: entry.key, value: parsed.value })
          }
          return [null, { data, pagination: { offset: response?.offset ?? 0, total: response?.total ?? 0 } }, 200]
        }
      )
    },
    { method: 'GET', path: valuesPath(scope), query: parts.join('&') }
  )
}

/**
 * Reads one environment variable. Not set resolves to the same 404 error a signed fetch gives.
 * @internal
 */
export async function getEnv(key: string): Promise<FetchResult<{ value: string }>> {
  const where = label('GetEnv', {}, key)
  return send(
    () =>
      callEngine(where, 'getEnv', { key }, (response: GetEnvResponse): FetchResult<{ value: string }> => {
        const value = response?.value ?? undefined
        return value === undefined ? notFound(where) : [null, { value }, 200]
      }),
    { method: 'GET', path: `/env/${encodeURIComponent(key)}` }
  )
}
