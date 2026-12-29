import { createHash, randomBytes, timingSafeEqual } from 'crypto'

/** Name of the variable that holds the token a client must send as `?token=` to open the data layer. */
export const DATA_LAYER_TOKEN = 'DATA_LAYER_TOKEN'
/** Name of the variable that lists, separated by commas, the extra page origins that may open the data layer. */
export const DATA_LAYER_ALLOWED_ORIGINS = 'DATA_LAYER_ALLOWED_ORIGINS'

export type DataLayerAccess = {
  /** When set, the upgrade request must carry it as `?token=`. */
  token?: string
  /** Page origins that may connect, besides the pages served from this machine. */
  allowedOrigins: string[]
}

/**
 * The address the preview server listens on when `HTTP_SERVER_HOST` names none. The data layer
 * edits the files of the project, so with it the server answers only this machine, unless a
 * phone has to reach the preview.
 */
export function defaultServerHost(options: { withDataLayer?: boolean; isMobile?: boolean }): string {
  return options.withDataLayer && !options.isMobile ? '127.0.0.1' : '0.0.0.0'
}

/** Tells if `host` names this machine only. */
export function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '')
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || /^127(\.\d{1,3}){3}$/.test(name)
}

/**
 * The data layer edits the files of the project, so only the editor on this machine opens it.
 * A request with no `Origin` comes from a program, not a page; a page must be served from
 * this machine or be listed in `allowedOrigins`.
 */
export function isOriginAllowed(origin: string | null | undefined, allowedOrigins: string[] = []): boolean {
  if (!origin) return true
  if (allowedOrigins.includes(origin)) return true
  try {
    return isLoopbackHost(new URL(origin).hostname)
  } catch (_) {
    return false
  }
}

/** Tells if `given` is the expected token. With no expected token every request passes. */
export function isTokenValid(expected: string | undefined, given: string | null | undefined): boolean {
  if (!expected) return true
  if (!given) return false
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(expected), digest(given))
}

/**
 * Works out who may open the data layer of a server that listens on `host`. The token is the
 * configured one; a server that answers other machines and has none gets a new one.
 */
export function createDataLayerAccess(options: {
  host: string
  token?: string
  allowedOrigins?: string
}): DataLayerAccess & { generated: boolean } {
  const allowedOrigins = (options.allowedOrigins ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0)
  if (options.token) return { token: options.token, allowedOrigins, generated: false }
  if (isLoopbackHost(options.host)) return { allowedOrigins, generated: false }
  return { token: randomBytes(16).toString('hex'), allowedOrigins, generated: true }
}

/** The answer to a request that may not open the data layer, or nothing when it may. */
export function refuseDataLayerRequest(
  access: DataLayerAccess,
  origin: string | null | undefined,
  token: string | null | undefined
): { status: number; body: string } | undefined {
  if (!isOriginAllowed(origin, access.allowedOrigins)) {
    return {
      status: 403,
      body: `Only pages served from this machine open the data layer. Set ${DATA_LAYER_ALLOWED_ORIGINS} to allow another origin.`
    }
  }
  if (!isTokenValid(access.token, token)) {
    return { status: 401, body: 'The data layer needs its token in the token query parameter.' }
  }
  return undefined
}
