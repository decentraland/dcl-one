// Error reports to Sentry from the web page: a crash is the only event, engine log lines are breadcrumbs on it.
// The rules shared with Sites are in `errorReportsCommon.ts`; the SDK is behind `Sdk`, and `errorReportsSdk.ts` is the browser's.

import { clip, Debounce, eventFrames, eventText, mechanismOf, pageKey, scrubCredentials, stripEvent, thrownValue, type PageError, type ReportEvent, type Sdk, type Severity } from './errorReportsCommon'

/** What the engine page's boot.js gets from `engine_error_reports_config`. */
export type ErrorReportsConfig = { dsn: string; release: string; environment: string; consent: boolean }

/** One entry of what the engine queued, in the order it happened (src/error_reports/queue.rs). */
export type EngineReport =
  | { kind: 'breadcrumb'; level: Exclude<Severity, 'fatal'>; category: string; message: string; timestamp: number }
  | { kind: 'panic'; message: string; stack: string }
  | { kind: 'tags'; tags: Record<string, string> }
  | { kind: 'consent'; consent: boolean }

/** The engine page's crash watchdog confirmed a dead or stalled engine. */
export type CrashReport = { message: string; source: string; reports: EngineReport[] }

/** What boot.js calls. */
export interface ErrorReports {
  start(config: ErrorReportsConfig): void
  reports(reports: EngineReport[]): void
  crash(report: CrashReport): void
}

export interface PageErrorReports extends ErrorReports {
  /** An uncaught error or unhandled rejection of the page, once `start` has run. */
  pageError(error: PageError): void
}

/** Scripts that only ever run in a scene's worker, and the pages of browser extensions: not ours to report. */
const NOT_OURS = [/\/(sandbox_worker|scene_guest|scene_global|scene_fetch|scene_rewrite)\.js\b/, /^(chrome|moz|safari|safari-web)-extension:/]

export function createErrorReports(sdk: Sdk): PageErrorReports {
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
    const edited = stripEvent(event)
    if (!consent) {
      // kept as context for the first event after the terms
      sdk.breadcrumb({ category: fromEngine ? 'engine' : 'page', level: 'error', message: eventText(edited) })
      return null
    }
    if (fromEngine) return edited
    if (eventFrames(edited).some((filename) => NOT_OURS.some((pattern) => pattern.test(filename)))) {
      sdk.breadcrumb({ category: 'scene', level: 'error', message: eventText(edited) })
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
    },
    pageError(error) {
      if (started) sdk.caught(thrownValue(error), { level: 'error', mechanism: mechanismOf(error.kind), handled: false })
    }
  }
}
