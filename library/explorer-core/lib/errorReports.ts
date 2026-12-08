// Error reports to Sentry from the web page: what the engine queued (analytics::error_reports), the
// page's own uncaught errors and the engine page's crash watchdog, under one set of rules. The SDK
// is behind `Sdk`, so the rules do not depend on it; `errorReportsSdk.ts` is the browser's.

export type Severity = 'fatal' | 'error' | 'warning' | 'info'

/** What the engine page's boot.js gets from `engine_error_reports_config`. */
export type ErrorReportsConfig = { dsn: string; release: string; environment: string; consent: boolean }

/** One entry of what the engine queued, in the order it happened (src/error_reports/queue.rs). */
export type EngineReport =
  | { kind: 'event'; category: string; logger: string; message: string }
  | { kind: 'breadcrumb'; level: Exclude<Severity, 'fatal'>; category: string; message: string; timestamp: number }
  | { kind: 'panic'; message: string; stack: string }
  | { kind: 'tags'; tags: Record<string, string> }
  | { kind: 'consent'; consent: boolean }

/** The engine page's crash watchdog confirmed a dead or stalled engine. */
export type CrashReport = { message: string; source: string; reports: EngineReport[] }

/** The part of an SDK event the rules read and edit. */
export type ReportEvent = {
  message?: string
  server_name?: string
  request?: unknown
  user?: unknown
  exception?: { values?: Array<{ type?: string; value?: string; stacktrace?: { frames?: Array<{ filename?: string }> } }> }
}

export type Crumb = { category: string; level: Exclude<Severity, 'fatal'>; message: string; timestamp?: number }

/** An exception to report: `stack` is the text of a JS stack, empty when there is none. */
export type Failure = { type: string; value: string; stack: string; level: Severity; category: string; mechanism: string }

export interface Sdk {
  /** Starts the client; it may send only while `canSend()` is true, and `beforeSend` can edit or drop an event. */
  start(options: {
    dsn: string
    release: string
    environment: string
    canSend: () => boolean
    beforeSend: <E extends ReportEvent>(event: E, fromEngine: boolean) => E | null
  }): void
  /** A message event from the engine's log. */
  message(event: { message: string; logger: string; category: string }): void
  failure(failure: Failure, fromEngine: boolean): void
  breadcrumb(crumb: Crumb): void
  /** Sets each tag; a value of undefined removes it. */
  setTags(tags: Record<string, string | undefined>): void
  /** Starts the release-health session and announces it. */
  startSession(): void
}

export interface ErrorReports {
  start(config: ErrorReportsConfig): void
  reports(reports: EngineReport[]): void
  crash(report: CrashReport): void
}

// Page errors a session sends, whatever their text: the engine keeps its own count.
const MAX_PAGE_ERRORS = 100
// The longest message reported, as on the engine's side.
const MAX_MESSAGE = 2000

/** Scripts that only ever run in a scene's worker, and the pages of browser extensions: not ours to report. */
const NOT_OURS = [/\/(sandbox_worker|scene_guest|scene_global|scene_fetch|scene_rewrite)\.js\b/, /^(chrome|moz|safari|safari-web)-extension:/]

const REDACTED = 'REDACTED'
const QUOTED_FIELD = /(["']?(?:access_?token|private_?key|signature)["']?\s*[:=]\s*)(["'])(?:(?!\2).)*\2/gi
const QUERY_TOKEN = /(\baccess_?token=)[^\s&#"'`\\<>)\]},;]+/gi

/** `text` with the value of every credential the engine's strings are known to carry replaced (the rule of `common::scrub`, without its base64 identities). */
export function scrubCredentials(text: string): string {
  return text.replace(QUOTED_FIELD, `$1$2${REDACTED}$2`).replace(QUERY_TOKEN, `$1${REDACTED}`)
}

const clip = (text: string): string => (text.length > MAX_MESSAGE ? text.slice(0, MAX_MESSAGE) : text)

/** The errors already reported, so a repeat is dropped, up to a bound. */
export class Debounce {
  private seen = new Set<string>()

  admit(key: string): boolean {
    if (this.seen.size >= MAX_PAGE_ERRORS || this.seen.has(key)) return false
    this.seen.add(key)
    return true
  }
}

function frames(event: ReportEvent): string[] {
  return (event.exception?.values ?? []).flatMap((value) => (value.stacktrace?.frames ?? []).map((frame) => frame.filename ?? ''))
}

function pageKey(event: ReportEvent): string {
  const first = event.exception?.values?.[0]
  const top = first?.stacktrace?.frames?.at(-1)?.filename ?? ''
  return `${first?.type ?? ''}|${first?.value ?? event.message ?? ''}|${top}`
}

export function createErrorReports(sdk: Sdk): ErrorReports {
  let started = false
  let consent = false
  let sessionStarted = false
  // a panic the engine queued: the watchdog's crash for the same panic is not a second report
  let panicked = false
  let tags: Record<string, string> = {}
  const debounce = new Debounce()

  const setConsent = (value: boolean): void => {
    consent = value
    if (consent && !sessionStarted) {
      sessionStarted = true
      sdk.startSession()
    }
  }

  const beforeSend = <E extends ReportEvent>(event: E, fromEngine: boolean): E | null => {
    const edited = scrub(event)
    if (!consent) {
      // kept as context for the first event after the terms
      sdk.breadcrumb({ category: fromEngine ? 'engine' : 'page', level: 'error', message: clip(edited.message ?? edited.exception?.values?.[0]?.value ?? 'error') })
      return null
    }
    if (fromEngine) return edited
    if (frames(edited).some((filename) => NOT_OURS.some((pattern) => pattern.test(filename)))) {
      sdk.breadcrumb({ category: 'scene', level: 'error', message: clip(edited.message ?? edited.exception?.values?.[0]?.value ?? 'error') })
      return null
    }
    return debounce.admit(pageKey(edited)) ? edited : null
  }

  const apply = (report: EngineReport): void => {
    switch (report.kind) {
      case 'consent':
        setConsent(report.consent)
        break
      case 'tags': {
        const removed = Object.fromEntries(Object.keys(tags).filter((name) => !(name in report.tags)).map((name) => [name, undefined]))
        tags = report.tags
        sdk.setTags({ ...removed, ...report.tags })
        break
      }
      case 'breadcrumb':
        sdk.breadcrumb({ category: report.category, level: report.level, message: report.message, timestamp: report.timestamp })
        break
      case 'event':
        sdk.message({ message: report.message, logger: report.logger, category: report.category })
        break
      case 'panic':
        panicked = true
        sdk.failure({ type: 'panic', value: report.message, stack: report.stack, level: 'fatal', category: 'panic', mechanism: 'panic' }, true)
        break
    }
  }

  return {
    start(config) {
      if (started) return
      started = true
      const { dsn, release, environment } = config
      sdk.start({ dsn, release, environment, canSend: () => consent, beforeSend })
      setConsent(config.consent)
    },
    reports(reports) {
      if (started) reports.forEach(apply)
    },
    crash({ message, source, reports }) {
      if (!started) return
      reports.forEach(apply)
      if (source === 'panic' && panicked) return
      sdk.failure({ type: source, value: clip(scrubCredentials(message)), stack: '', level: 'fatal', category: source, mechanism: 'watchdog' }, true)
    }
  }
}

function scrub<E extends ReportEvent>(event: E): E {
  const edited: ReportEvent = { ...event }
  delete edited.server_name
  delete edited.request
  delete edited.user
  if (edited.message !== undefined) edited.message = clip(scrubCredentials(edited.message))
  if (edited.exception?.values) {
    edited.exception = {
      ...edited.exception,
      values: edited.exception.values.map((value) => (value.value === undefined ? value : { ...value, value: clip(scrubCredentials(value.value)) }))
    }
  }
  return edited as E
}
