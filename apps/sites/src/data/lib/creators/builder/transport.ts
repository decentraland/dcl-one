import { catalystUrl } from '../../catalyst/bases'
import { config } from '../config'
import { isDecentralandHost } from '../config/env'
import { signedFetch } from '../auth'

export class BuilderServerError extends Error {
  status: number
  data?: unknown
  reason?: string
  retryAfterSecs?: number
  path?: string

  constructor(
    message: string,
    status: number,
    data?: unknown,
    { reason, retryAfterSecs, path }: { reason?: string; retryAfterSecs?: number; path?: string } = {}
  ) {
    super(message)
    this.name = 'BuilderServerError'
    this.status = status
    this.data = data
    this.reason = reason
    this.retryAfterSecs = retryAfterSecs
    this.path = path
  }
}

const BOUND_STATUSES = [408, 413, 429, 507]
const UNAVAILABLE_STATUS = 503
const UPLOAD_PATH = /^\/items\/[^/]+\/(files|videos)$/

export type BoundRefusal = { message: string; retryAfterSecs?: number }

/** The node's refusal at one of its bounds (body, budget, upload place, storage) when it said why; a 503 only for a file or video upload. */
export function boundRefusal(error: unknown): BoundRefusal | null {
  if (!(error instanceof BuilderServerError) || !error.reason) return null
  const atBound =
    BOUND_STATUSES.includes(error.status) || (error.status === UNAVAILABLE_STATUS && UPLOAD_PATH.test(error.path ?? ''))
  if (!atBound) return null
  return { message: error.reason, retryAfterSecs: error.retryAfterSecs }
}

function retryAfterSecs(response: Response): number | undefined {
  const seconds = Number(response.headers.get('Retry-After'))
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined
}

/** A 4xx from builder-server: sending it again fails the same way, so it is the user's to fix. Anything else is transient or needs a look. */
export function isRefusedRequest(error: unknown): boolean {
  return error instanceof BuilderServerError && error.status >= 400 && error.status < 500
}

const OUT_OF_REACH_STATUSES = [401, 403, 404]

export function isOutOfReach(error: unknown): boolean {
  return error instanceof BuilderServerError && OUT_OF_REACH_STATUSES.includes(error.status)
}

export const baseUrl = (host = typeof window === 'undefined' ? '' : window.location.host) =>
  isDecentralandHost(host) ? config.get('BUILDER_SERVER_URL') : `${catalystUrl()}/builder-api/v1`

/** Whether this page's builder-api is upstream builder-server rather than the node's. @returns true on a Decentraland host (where a 401 may mean a signer the chain copy has not caught up with); elsewhere a 401 only means an unknown identity. */
export const servedByUpstream = (host = typeof window === 'undefined' ? '' : window.location.host) =>
  isDecentralandHost(host)

export const UNPUBLISHED_COLLECTION_STATUS = 409

export const COLLECTION_LOCKED_STATUS = 423
export const ALREADY_PUBLISHED_STATUS = 409

export async function request<T>(
  address: string | undefined,
  method: string,
  path: string,
  query = '',
  body?: unknown,
  expectData = true
): Promise<T> {
  const init: RequestInit = { method }
  if (body instanceof FormData) {
    init.body = body
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = { 'Content-Type': 'application/json' }
  }
  const response = await signedFetch(address, baseUrl(), `${path}${query}`, init)
  const parsed = (await response.json().catch(() => {
    throw new BuilderServerError(
      `builder-server returned a non-JSON response: ${method} ${path} (${response.status})`,
      response.status
    )
  })) as { ok?: boolean; data?: T; error?: string }
  if (!response.ok || parsed.ok === false || (expectData && parsed.data === undefined)) {
    throw new BuilderServerError(
      parsed.error ?? `builder-server request failed: ${method} ${path} (${response.status})`,
      response.status,
      parsed.data,
      { reason: parsed.error, retryAfterSecs: retryAfterSecs(response), path }
    )
  }
  return parsed.data as T
}
