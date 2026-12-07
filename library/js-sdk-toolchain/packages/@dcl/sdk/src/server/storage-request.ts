import type {
  DeleteValueRequest,
  GetEnvRequest,
  GetEnvResponse,
  GetValueRequest,
  GetValueResponse,
  ListValuesRequest,
  ListValuesResponse,
  SceneStorageFailure,
  SetValueRequest,
  WriteValueResponse
} from '~system/SceneStorage'
import type { GetValuesResult } from './storage/constants'
import { errorMessage } from './storage/error-message'
import { getStorageServerUrl, isPreviewRealm } from './storage-url'
import type { FetchResult } from './utils'
import { handleFetchResponse, wrapSignedFetch } from './utils'

declare let require: any

type SceneStorageModule = {
  getValue?(body: GetValueRequest): Promise<GetValueResponse>
  setValue?(body: SetValueRequest): Promise<WriteValueResponse>
  deleteValue?(body: DeleteValueRequest): Promise<WriteValueResponse>
  listValues?(body: ListValuesRequest): Promise<ListValuesResponse>
  getEnv?(body: GetEnvRequest): Promise<GetEnvResponse>
}

type Operation = keyof SceneStorageModule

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

// undefined: not loaded yet; null: this engine does not offer it
let sceneStorage: SceneStorageModule | null | undefined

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

// The engine function for an operation, or undefined when the URL path must be used
async function engineCall<K extends Operation>(operation: K): Promise<SceneStorageModule[K] | undefined> {
  const engine = loadSceneStorage()
  if (!engine || typeof engine[operation] !== 'function') return undefined
  if (await isPreviewRealm()) return undefined
  return engine[operation]!.bind(engine) as SceneStorageModule[K]
}

function errorCode(error: unknown): number {
  if (error === undefined || error === null) return SceneStorageError.SSE_UNAVAILABLE
  if (typeof error === 'string') return SceneStorageError[error] ?? -1
  return typeof error === 'number' ? error : -1
}

const UNAVAILABLE = Symbol('unavailable')
type EngineResult<T> = FetchResult<T> | typeof UNAVAILABLE

// Calls the engine; UNAVAILABLE means the URL path must be used instead
async function callEngine<Req, Res extends { failure?: SceneStorageFailure }, T>(
  label: string,
  call: (body: Req) => Promise<Res>,
  body: Req,
  read: (response: Res) => FetchResult<T>
): Promise<EngineResult<T>> {
  let response: Res
  try {
    response = await call(body)
  } catch (error) {
    const message = errorMessage(error, 'SceneStorage request failed')
    if (message.includes(NOT_IMPLEMENTED)) {
      sceneStorage = null
      return UNAVAILABLE
    }
    console.error(`Error in ${label}`, { error })
    return [message, null, undefined]
  }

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

async function storageUrl(path: string, query = ''): Promise<string> {
  const baseUrl = await getStorageServerUrl()
  return query ? `${baseUrl}${path}?${query}` : `${baseUrl}${path}`
}

/**
 * Reads one stored value. Not found resolves to the same 404 error a signed fetch gives.
 *
 * Every operation goes through `~system/SceneStorage` when the engine offers it, or else as
 * a signed fetch to the storage server URL. Preview always uses the URL (the local preview
 * server). Failures resolve to an error tuple, as wrapSignedFetch does; the promise rejects
 * only when the realm (and so the storage URL) cannot be resolved.
 * @internal
 */
export async function getValue<T = unknown>(key: string, scope: StorageScope = {}): Promise<FetchResult<{ value: T }>> {
  const call = await engineCall('getValue')
  if (call) {
    const where = label('GetValue', scope, key)
    const result = await callEngine(where, call, { key, player: scope.player }, (response) => {
      const valueJson = response?.valueJson ?? undefined
      if (valueJson === undefined) return notFound<{ value: T }>(where)
      const data = parseValue(where, valueJson)
      return data ? [null, data as { value: T }, 200] : ['Failed to parse response', null, 200]
    })
    if (result !== UNAVAILABLE) return result
  }

  return wrapSignedFetch<{ value: T }>({ url: await storageUrl(valuePath(key, scope)) })
}

/**
 * Stores a value. `body` is the `{ value }` envelope from serializeStorageValue; the engine
 * receives the value's JSON alone.
 * @internal
 */
export async function setValue(key: string, body: string, scope: StorageScope = {}): Promise<FetchResult<unknown>> {
  const call = await engineCall('setValue')
  if (call) {
    const valueJson =
      body.startsWith(ENVELOPE_START) && body.endsWith('}')
        ? body.slice(ENVELOPE_START.length, -1)
        : JSON.stringify(JSON.parse(body).value)
    const result = await callEngine(
      label('SetValue', scope, key),
      call,
      { key, valueJson, player: scope.player },
      (): FetchResult<unknown> => [null, {}, 204]
    )
    if (result !== UNAVAILABLE) return result
  }

  return wrapSignedFetch({
    url: await storageUrl(valuePath(key, scope)),
    init: {
      method: 'PUT',
      headers: {
        'content-type': 'application/json'
      },
      body
    }
  })
}

/**
 * Deletes a value. A missing key resolves to the same 404 error a signed fetch gives.
 * @internal
 */
export async function deleteValue(key: string, scope: StorageScope = {}): Promise<FetchResult<unknown>> {
  const call = await engineCall('deleteValue')
  if (call) {
    const result = await callEngine(
      label('DeleteValue', scope, key),
      call,
      { key, player: scope.player },
      (): FetchResult<unknown> => [null, {}, 204]
    )
    if (result !== UNAVAILABLE) return result
  }

  return wrapSignedFetch({
    url: await storageUrl(valuePath(key, scope)),
    init: {
      method: 'DELETE',
      headers: {}
    }
  })
}

/**
 * Lists stored values, with the `{ data, pagination }` shape of the storage service.
 * @internal
 */
export async function listValues(options: ListValuesOptions = {}): Promise<FetchResult<GetValuesResult>> {
  const { prefix, limit, offset, player } = options
  const scope = { player }

  const call = await engineCall('listValues')
  if (call) {
    const where = label('ListValues', scope)
    const invalid = [limit, offset].some(
      (n) => !!n && (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_UINT32)
    )
    if (invalid) {
      const message = 'limit and offset must be whole numbers from 0 to 4294967295'
      console.error(`Error in ${where}: ${message}`, { limit, offset })
      return [message, null, undefined]
    }
    const result = await callEngine(
      where,
      call,
      { prefix: prefix || undefined, limit: limit || undefined, offset: offset || undefined, player },
      (response): FetchResult<GetValuesResult> => {
        const data: GetValuesResult['data'] = []
        for (const entry of response?.values ?? []) {
          const parsed = parseValue(where, entry.valueJson)
          if (!parsed) return ['Failed to parse response', null, 200]
          data.push({ key: entry.key, value: parsed.value })
        }
        return [null, { data, pagination: { offset: response?.offset ?? 0, total: response?.total ?? 0 } }, 200]
      }
    )
    if (result !== UNAVAILABLE) return result
  }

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

  return wrapSignedFetch<GetValuesResult>({ url: await storageUrl(valuesPath(scope), parts.join('&')) })
}

/**
 * Reads one environment variable. Not set resolves to the same 404 error a signed fetch gives.
 * @internal
 */
export async function getEnv(key: string): Promise<FetchResult<{ value: string }>> {
  const call = await engineCall('getEnv')
  if (call) {
    const where = label('GetEnv', {}, key)
    const result = await callEngine(where, call, { key }, (response): FetchResult<{ value: string }> => {
      const value = response?.value ?? undefined
      return value === undefined ? notFound(where) : [null, { value }, 200]
    })
    if (result !== UNAVAILABLE) return result
  }

  return wrapSignedFetch<{ value: string }>({ url: await storageUrl(`/env/${encodeURIComponent(key)}`) })
}
