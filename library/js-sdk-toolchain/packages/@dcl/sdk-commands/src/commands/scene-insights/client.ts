import type { CliComponents } from '../../components'
import type { CliErrorName } from '../../logic/error'
import { CliError } from '../../logic/error'
import { stripControlCharacters } from './format'
import type { LogLevel } from './inputs'
import { LOG_LEVELS } from './inputs'
import type { InsightsSession } from './session'
import type { ExecutionsResult, LogEntry, LogSearchResult, MetricNamesResult, MetricSeries } from './types'

/** Query parameters; undefined values are left out. */
export type Query = Record<string, string | number | undefined>

/** Retries of a request the service refused for capacity (429/503 with Retry-After). */
const MAX_BUSY_RETRIES = 3
const MAX_RETRY_AFTER_MS = 10_000
/** Reconnect delays of a tail whose connection failed, doubled up to the maximum. */
const TAIL_RECONNECT_MIN_MS = 1_000
const TAIL_RECONNECT_MAX_MS = 30_000
/** Event ids remembered to drop the lines the service sends twice around a reconnect. */
const TAIL_SEEN_IDS = 10_000

export interface InsightsClient {
  searchLogs(query: Query): Promise<LogSearchResult>
  listExecutions(query: Query): Promise<ExecutionsResult>
  /** The metrics with data for the scene (`GET <scene>/metrics`). */
  listMetrics(query: Query): Promise<MetricNamesResult>
  /** One metric's series (`GET <scene>/metrics/<metric>/series`); the metric name is part of the signed path. */
  getMetricSeries(metric: string, query: Query): Promise<MetricSeries>
  /**
   * Follows the live tail until `signal` aborts or the service ends the stream with an error.
   * Reconnects on its own after a dropped connection or a server restart, resuming from the last
   * event, and never delivers the same line twice.
   */
  tail(options: {
    lines?: number
    level?: string
    query?: string
    signal?: AbortSignal
    onLog: (entry: LogEntry) => void
  }): Promise<void>
}

export interface ServerSentEvent {
  event: string
  data: string
  id?: string
  retry?: number
}

/**
 * Incremental `text/event-stream` parser: feed it decoded chunks, and it calls `onEvent` for every
 * complete event. Comments (`: ping`) are skipped.
 */
export function createSseParser(onEvent: (event: ServerSentEvent) => void) {
  let buffer = ''
  let event = ''
  let data: string[] = []
  let id: string | undefined
  let retry: number | undefined

  function dispatch() {
    if (data.length > 0 || retry !== undefined) {
      onEvent({ event: event || 'message', data: data.join('\n'), id, retry })
    }
    event = ''
    data = []
    id = undefined
    retry = undefined
  }

  return {
    push(chunk: string) {
      buffer += chunk
      const lines = buffer.split(/\r\n|\r|\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line === '') {
          dispatch()
          continue
        }
        if (line.startsWith(':')) continue
        const separator = line.indexOf(':')
        const field = separator === -1 ? line : line.slice(0, separator)
        let value = separator === -1 ? '' : line.slice(separator + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'event') event = value
        else if (field === 'data') data.push(value)
        else if (field === 'id') id = value
        else if (field === 'retry' && /^\d+$/.test(value)) retry = parseInt(value, 10)
      }
    }
  }
}

/** Remembers the most recent ids, forgetting the oldest past its capacity. */
export function createRecentIds(capacity: number) {
  const ids = new Set<string>()
  return {
    /** Records the id; false when it was already seen. */
    add(id: string): boolean {
      if (ids.has(id)) return false
      ids.add(id)
      if (ids.size > capacity) {
        ids.delete(ids.values().next().value as string)
      }
      return true
    }
  }
}

/** The Retry-After delay of a response, bounded, in milliseconds. */
export function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('retry-after'))
  return Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000, MAX_RETRY_AFTER_MS)
}

/** The error name of each status a caller can act on; anything else is a plain request failure. */
const ERRORS_BY_STATUS: Record<number, { name: CliErrorName; hint?: string }> = {
  400: { name: 'SCENE_INSIGHTS_INVALID_ARGUMENT' },
  401: {
    name: 'SCENE_INSIGHTS_UNAUTHORIZED',
    hint: 'the session was refused; run "sdk-commands scene-insights login" to sign a new one'
  },
  403: {
    name: 'SCENE_INSIGHTS_FORBIDDEN',
    hint: "check the server reason: the login must grant the requested Insights operation, and the wallet needs logsPermissions, World owner/deployment access covering the entire scene, or Genesis City owner or delegated LAND manager rights on the scene's base parcel"
  },
  404: { name: 'SCENE_INSIGHTS_NOT_FOUND', hint: 'no deployed scene matches the World or parcel' },
  422: { name: 'SCENE_INSIGHTS_UNAVAILABLE', hint: 'the result is too large; narrow --from/--to or the filters' },
  429: { name: 'SCENE_INSIGHTS_UNAVAILABLE', hint: 'too many requests; try again shortly' },
  503: { name: 'SCENE_INSIGHTS_UNAVAILABLE', hint: 'try again shortly' },
  504: { name: 'SCENE_INSIGHTS_UNAVAILABLE', hint: 'the query timed out; narrow --from/--to or the filters' }
}

/** Turns an error response into a CliError named after what went wrong, saying what to do about it. */
export async function errorFromResponse(response: Response): Promise<CliError<CliErrorName>> {
  let reason = ''
  try {
    const text = await response.text()
    try {
      reason = String(JSON.parse(text).error ?? text)
    } catch {
      reason = text
    }
  } catch {
    // keep the status alone
  }
  reason = stripControlCharacters(reason)

  const { name, hint } = ERRORS_BY_STATUS[response.status] ?? { name: 'SCENE_INSIGHTS_REQUEST_FAILED' }
  const message = `The insights service answered ${response.status}${reason ? `: ${reason}` : ''}${hint ? ` (${hint})` : ''}`
  return new CliError(name, message)
}

/** A request that never got an answer (DNS, connection refused, reset). */
function unreachable(baseUrl: string, error: unknown): CliError<'SCENE_INSIGHTS_UNAVAILABLE'> {
  const cause = (error as { cause?: { code?: string } })?.cause?.code ?? (error as Error)?.message
  return new CliError('SCENE_INSIGHTS_UNAVAILABLE', `Could not reach ${baseUrl}${cause ? ` (${cause})` : ''}`)
}

/** Whether a parsed `log` event has the fields the tail prints and filters on. */
function isLogEntry(value: unknown): value is LogEntry {
  const entry = value as Partial<LogEntry> | null
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.message === 'string' &&
    typeof entry.level === 'string' &&
    typeof entry.source === 'string' &&
    typeof entry.timestamp === 'string'
  )
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })

/** Every route names the scene in its path, which the signature covers; nothing else is signed. */
const METADATA = '{}'

/** The scene a client reads, as each service contract names it. */
export interface InsightsScene {
  /** `/v1/realms/{realm}/scenes/{parcel}`, the parcel raw; undefined when only a World name is known */
  path?: string
  /** The signed metadata the previous service reads the scene from */
  legacyMetadata: string
}

/**
 * What a 404 says about the route: `missing` when the body is not the `{"error"}` envelope (the
 * previous service answers a route it lacks with a plain `Not found`), `no-such-route` when
 * catalyst-scene-insights lacks it, `scene` for an envelope about the scene.
 */
async function classify404(response: Response): Promise<'missing' | 'no-such-route' | 'scene'> {
  let error: unknown
  try {
    error = (JSON.parse(await response.clone().text()) as { error?: unknown } | null)?.error
  } catch {
    return 'missing'
  }
  if (typeof error !== 'string') return 'missing'
  return error === 'No such route' ? 'no-such-route' : 'scene'
}

/** Whether an entry passes the tail filters, which the previous service does not apply itself. */
export function matchesTailFilters(entry: LogEntry, filters: { level?: string; query?: string }): boolean {
  if (filters.level && LOG_LEVELS.indexOf(entry.level) < LOG_LEVELS.indexOf(filters.level as LogLevel)) {
    return false
  }
  return !filters.query || entry.message.toLowerCase().includes(filters.query.toLowerCase())
}

/**
 * Client of the scene insights service for one scene. It reads the scene routes
 * (`/v1/realms/{realm}/scenes/{parcel}/...`, the parcel raw: an encoded comma would not match the
 * path the service checks the signature against), signed with `{}`.
 *
 * Until every host serves catalyst-scene-insights, a 404 that is not its `{"error"}` envelope
 * switches the client, for the rest of the command, to the previous service's routes (`/v1/logs`,
 * `/v1/logs/tail`, `/v1/executions`, `/v1/metrics`), signed with the scene metadata. A scene
 * known only by its World name has no scene route and uses those directly.
 */
export function createInsightsClient(
  components: Pick<CliComponents, 'fetch' | 'logger'>,
  baseUrl: string,
  session: InsightsSession,
  scene: InsightsScene
): InsightsClient {
  const { fetch, logger } = components
  const base = baseUrl.replace(/\/+$/, '')
  let legacy = !scene.path

  function urlFor(pathname: string, query: Query = {}): string {
    const url = new URL(base + pathname)
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    return url.toString()
  }

  /** The route and signed metadata of `suffix` (`/logs`, `/metrics`...) under the current contract. */
  function route(suffix: string, legacySuffix: string = suffix): { pathname: string; metadata: string } {
    return legacy
      ? { pathname: `/v1${legacySuffix}`, metadata: scene.legacyMetadata }
      : { pathname: `${scene.path}${suffix}`, metadata: METADATA }
  }

  /**
   * Handles a 404 for the contract switch: true when the client moved to the previous service's
   * routes and should send again; throws when no contract fits; false for a 404 about the scene.
   */
  async function switchedOn404(response: Response): Promise<boolean> {
    if (response.status !== 404) return false
    const kind = await classify404(response)
    if (!legacy && kind === 'missing') {
      await response.body?.cancel()
      legacy = true
      return true
    }
    if (legacy && kind === 'missing') {
      await response.body?.cancel()
      throw new CliError('SCENE_INSIGHTS_REQUEST_FAILED', `${base} does not serve the scene insights routes`)
    }
    if (legacy && kind === 'no-such-route') {
      await response.body?.cancel()
      // catalyst-scene-insights: every route names a parcel
      throw new CliError(
        'SCENE_INSIGHTS_MISSING_SCENE',
        'Provide --position with a parcel of the scene, or run from its project (scene.json)'
      )
    }
    return false
  }

  async function get<T>(suffix: string, query: Query): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const { pathname, metadata } = route(suffix)
      let response: Response
      try {
        response = await fetch.fetch(urlFor(pathname, query), {
          headers: { ...session.sign('GET', pathname, metadata), Accept: 'application/json' }
        })
      } catch (error) {
        throw unreachable(base, error)
      }
      if (response.ok) {
        return readJson<T>(response)
      }
      if (await switchedOn404(response)) {
        attempt--
        continue
      }
      if ((response.status === 429 || response.status === 503) && attempt < MAX_BUSY_RETRIES) {
        const delay = retryAfterMs(response)
        // an unread body keeps its socket until it is garbage collected
        await response.body?.cancel()
        logger.log(`The insights service is busy (${response.status}); retrying in ${Math.ceil(delay / 1000)}s`)
        await sleep(delay)
        continue
      }
      throw await errorFromResponse(response)
    }
  }

  async function readJson<T>(response: Response): Promise<T> {
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      throw unreachable(base, error)
    }
    try {
      return JSON.parse(text) as T
    } catch {
      throw new CliError(
        'SCENE_INSIGHTS_REQUEST_FAILED',
        `The insights service answered ${response.status} with a body that is not JSON: ${stripControlCharacters(text.slice(0, 200))}`
      )
    }
  }

  async function tail({ lines, level, query, signal, onLog }: Parameters<InsightsClient['tail']>[0]): Promise<void> {
    const seen = createRecentIds(TAIL_SEEN_IDS)
    let lastEventId: string | undefined
    let reconnectMs = TAIL_RECONNECT_MIN_MS

    while (!signal?.aborted) {
      let serverRetryMs: number | undefined
      let streamError: string | undefined

      // Replayed lines all carry the stream's start position, so a different id marks the first
      // live line. Until one arrives the replay may be incomplete, and a reconnect asks for it
      // again (`seen` drops what was already shown) rather than resuming past it. The previous
      // service sends replayed lines without an id, so any id there is a live line's.
      const replaying = !lastEventId && !!lines
      const sharedReplayId = !legacy
      let replayId: string | undefined

      try {
        const { pathname, metadata } = route('/logs', '/logs/tail')
        const params = legacy
          ? { lines: replaying ? lines : undefined }
          : { level, q: query, limit: replaying ? lines : undefined }
        const response = await fetch.fetch(urlFor(pathname, params), {
          headers: {
            ...session.sign('GET', pathname, metadata),
            Accept: 'text/event-stream',
            ...(lastEventId && { 'Last-Event-ID': lastEventId })
          },
          signal
        })

        if (!response.ok && (await switchedOn404(response))) {
          continue
        } else if (!response.ok) {
          if (response.status !== 429 && response.status !== 503) {
            throw await errorFromResponse(response)
          }
          serverRetryMs = retryAfterMs(response)
          await response.body?.cancel()
          logger.log(`The insights service is busy (${response.status}); reconnecting`)
        } else if (response.body) {
          reconnectMs = TAIL_RECONNECT_MIN_MS
          const decoder = new TextDecoder()
          const parser = createSseParser((event) => {
            if (event.retry !== undefined) serverRetryMs = event.retry
            if (event.event === 'error') {
              try {
                streamError = String(JSON.parse(event.data).error)
              } catch {
                streamError = event.data
              }
              streamError = stripControlCharacters(streamError)
            } else if (event.event === 'log') {
              if (event.id && replaying && sharedReplayId && (replayId === undefined || replayId === event.id)) {
                replayId = event.id
              } else if (event.id) {
                lastEventId = event.id
              }
              // skipped rather than thrown: a throw here reads as a dropped connection and resumes at the same line
              let entry: unknown
              try {
                entry = JSON.parse(event.data)
              } catch {
                entry = undefined
              }
              if (!isLogEntry(entry)) {
                logger.log(
                  `Skipped a malformed log line from the insights service${event.id ? ` (event ${event.id})` : ''}`
                )
                return
              }
              if (sharedReplayId || matchesTailFilters(entry, { level, query })) {
                // an empty id means the line has none: never treat it as a repeat
                if (!entry.id || seen.add(entry.id)) onLog(entry)
              }
            }
          })
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            parser.push(decoder.decode(chunk, { stream: true }))
          }
        }
      } catch (e) {
        if (signal?.aborted) return
        if (e instanceof CliError) throw e
        logger.log(`The tail connection dropped (${(e as Error).message}); reconnecting`)
      }

      if (streamError !== undefined) {
        throw new CliError('SCENE_INSIGHTS_STREAM_ENDED', `The insights service ended the tail: ${streamError}`)
      }
      if (signal?.aborted) return

      const delay = serverRetryMs ?? reconnectMs
      reconnectMs = Math.min(reconnectMs * 2, TAIL_RECONNECT_MAX_MS)
      await sleep(delay, signal)
    }
  }

  return {
    searchLogs: (query) => get<LogSearchResult>('/logs', query),
    listExecutions: (query) => get<ExecutionsResult>('/executions', query),
    listMetrics: (query) => get<MetricNamesResult>('/metrics', query),
    getMetricSeries: (metric, query) => get<MetricSeries>(`/metrics/${encodeURIComponent(metric)}/series`, query),
    tail
  }
}
