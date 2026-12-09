// What every web reporter to Sentry shares, the Explorer's and Sites': event rules, credential scrubbing and the SDK seam.
// Nothing here knows the engine, a route or a DSN; `errorReportsSdk.ts` is the browser's SDK behind `Sdk`.

export type Severity = 'fatal' | 'error' | 'warning' | 'info'

/** The part of an SDK event the rules read and edit. */
export type ReportEvent = {
  message?: string
  server_name?: string
  request?: unknown
  user?: unknown
  extra?: Record<string, unknown>
  exception?: {
    values?: Array<{
      type?: string
      value?: string
      mechanism?: { type?: string }
      stacktrace?: { frames?: Array<{ filename?: string; abs_path?: string }> }
    }>
  }
}

export type Crumb = { category: string; level: Exclude<Severity, 'fatal'>; message: string; timestamp?: number }

/** An exception to report: `stack` is the text of a JS stack, empty when there is none. */
export type Failure = { type: string; value: string; stack: string; level: Severity; category: string; mechanism: string }

/** An error the page caught or saw: `mechanism` says where, `tags` and `extras` go with the event. */
export type CaughtOptions = {
  level: Severity
  mechanism: string
  handled: boolean
  tags?: Record<string, string>
  extras?: Record<string, string>
}

export interface Sdk {
  /** Starts the client; it may send only while `canSend()` is true, and `beforeSend` can edit or drop an event. */
  start(options: {
    dsn: string
    release?: string
    environment: string
    canSend: () => boolean
    beforeSend: <E extends ReportEvent>(event: E, fromEngine: boolean) => E | null
    /** Breadcrumbs kept for the next event, 100 by default. */
    maxBreadcrumbs?: number
  }): void
  failure(failure: Failure, fromEngine: boolean): void
  /** An error as it was thrown, with its own stack. */
  caught(error: unknown, options: CaughtOptions): void
  breadcrumb(crumb: Crumb): void
  /** Sets each tag; a value of undefined removes it. */
  setTags(tags: Record<string, string | undefined>): void
  /** Starts the release-health session and announces it. */
  startSession(): void
}

// Page errors a session sends, whatever their text.
const MAX_PAGE_ERRORS = 100
// The longest message reported, as on the engine's side.
const MAX_MESSAGE = 2000

const REDACTED = 'REDACTED'
const QUOTED_FIELD = /(["']?(?:access_?token|private_?key|signature)["']?\s*[:=]\s*)(["'])(?:(?!\2).)*\2/gi
const QUERY_TOKEN = /(\baccess_?token=)[^\s&#"'`\\<>)\]},;]+/gi

/** `text` with the value of every credential the engine's strings are known to carry replaced (the rule of `common::scrub`, without its base64 identities). */
export function scrubCredentials(text: string): string {
  return text.replace(QUOTED_FIELD, `$1$2${REDACTED}$2`).replace(QUERY_TOKEN, `$1${REDACTED}`)
}

export const clip = (text: string): string => (text.length > MAX_MESSAGE ? text.slice(0, MAX_MESSAGE) : text)

/** The errors already reported, so a repeat is dropped, up to a bound. */
export class Debounce {
  private seen = new Set<string>()

  admit(key: string): boolean {
    if (this.seen.size >= MAX_PAGE_ERRORS || this.seen.has(key)) return false
    this.seen.add(key)
    return true
  }
}

/** The file of every stack frame of the event. */
export function eventFrames(event: ReportEvent): string[] {
  return (event.exception?.values ?? []).flatMap((value) => (value.stacktrace?.frames ?? []).map((frame) => frame.filename ?? ''))
}

/** What makes two page errors the same one: type, text and the file of the innermost frame. */
export function pageKey(event: ReportEvent): string {
  const first = event.exception?.values?.[0]
  const top = first?.stacktrace?.frames?.at(-1)?.filename ?? ''
  return `${first?.type ?? ''}|${first?.value ?? event.message ?? ''}|${top}`
}

/** The text of an event that stands for it in a breadcrumb. */
export function eventText(event: ReportEvent): string {
  return clip(event.message ?? event.exception?.values?.[0]?.value ?? 'error')
}

/** The event without the server name, the request and the user, with each text scrubbed by `scrub`. */
export function stripEvent<E extends ReportEvent>(event: E, scrub: (text: string) => string = scrubCredentials): E {
  const edited: ReportEvent = { ...event }
  delete edited.server_name
  delete edited.request
  delete edited.user
  if (edited.message !== undefined) edited.message = clip(scrub(edited.message))
  if (edited.exception?.values) {
    edited.exception = {
      ...edited.exception,
      values: edited.exception.values.map((value) => (value.value === undefined ? value : { ...value, value: clip(scrub(value.value)) }))
    }
  }
  return edited as E
}

export type PageErrorKind = 'onerror' | 'unhandledrejection' | 'caught'

/** An error the page raised: an uncaught one, an unhandled rejection or one a boundary caught. */
export type PageError = {
  kind: PageErrorKind
  error: unknown
  /** The text of an uncaught error that carries no error object, and where it came from. */
  message?: string
  filename?: string
  lineno?: number
  colno?: number
  /** The user action a caught error belongs to, and facts about it: plain strings only. */
  flow?: string
  extras?: Record<string, string>
}

const MECHANISMS: Record<PageErrorKind, string> = { onerror: 'onerror', unhandledrejection: 'onunhandledrejection', caught: 'react.error_boundary' }

/** The mechanism an event of this kind carries; the two uncaught ones are what no code handled. */
export const mechanismOf = (kind: PageErrorKind): string => MECHANISMS[kind]
export const isUncaught = (mechanism: string | undefined): boolean => mechanism === MECHANISMS.onerror || mechanism === MECHANISMS.unhandledrejection

/** What to hand the SDK for `report`: the error itself when it is an object, else an error made from the text and place. */
export function thrownValue(report: PageError): unknown {
  const { kind, error, message, filename, lineno, colno } = report
  if (kind === 'caught' || (typeof error === 'object' && error !== null)) return error
  const made = new Error(kind === 'unhandledrejection' ? `Non-Error promise rejection captured with value: ${String(error)}` : (message ?? String(error ?? '')))
  if (kind === 'unhandledrejection') made.name = 'UnhandledRejection'
  // the stack of an error made here would name this file as the source
  made.stack = filename ? `${made.name}: ${made.message}\n    at ${filename}:${lineno ?? 0}:${colno ?? 0}` : ''
  return made
}
