// The page side of the engine's error reports: boot.js hands the config, the reports and a crash to
// this sink, which loads the SDK only when the build has a DSN. It also takes the page's errors that no other reporter owns.

import { createErrorReports, type CrashReport, type EngineReport, type ErrorReports, type ErrorReportsConfig, type PageErrorReports } from './errorReports'
import { addPageErrorSink } from './pageErrors'

declare global {
  interface Window {
    // Set before boot.js is injected; boot.js calls it once the engine says the build reports errors.
    __bevyErrorReports?: ErrorReports
  }
}

/** Makes `window.__bevyErrorReports` for boot.js (deploy/web/engine/boot.js). */
export function installErrorReports(win: Window): void {
  let loaded: Promise<PageErrorReports | undefined> | undefined
  // the SDK loads on the first call; calls run in the order they were made
  const reporter = (): Promise<PageErrorReports | undefined> =>
    (loaded ??= import('./errorReportsSdk').then(
      ({ browserSdk }) => createErrorReports(browserSdk),
      () => undefined
    ))
  const forward = (call: (reports: PageErrorReports) => void): void => {
    void reporter().then((reports) => reports && call(reports))
  }
  let started = false
  win.__bevyErrorReports = {
    start: (config: ErrorReportsConfig) => {
      started = true
      forward((reports) => reports.start(config))
    },
    reports: (entries: EngineReport[]) => forward((reports) => reports.reports(entries)),
    crash: (report: CrashReport) => forward((reports) => reports.crash(report))
  }
  // no path claim: the errors of every page no other reporter claims are the Explorer's, once the engine has started the reports
  addPageErrorSink(win, { report: (error) => started && forward((reports) => reports.pageError(error)) })
}
