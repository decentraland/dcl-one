// The page side of the engine's error reports: boot.js hands the config, the reports and a crash to
// this sink, which loads the SDK only when the build has a DSN.

import { createErrorReports, type CrashReport, type EngineReport, type ErrorReports, type ErrorReportsConfig } from './errorReports'

declare global {
  interface Window {
    // Set before boot.js is injected; boot.js calls it once the engine says the build reports errors.
    __bevyErrorReports?: ErrorReports
  }
}

/** Makes `window.__bevyErrorReports` for boot.js (deploy/web/engine/boot.js). */
export function installErrorReports(win: Window): void {
  let loaded: Promise<ErrorReports | undefined> | undefined
  // the SDK loads on the first call; calls run in the order they were made
  const reporter = (): Promise<ErrorReports | undefined> =>
    (loaded ??= import('./errorReportsSdk').then(
      ({ browserSdk }) => createErrorReports(browserSdk),
      () => undefined
    ))
  const forward = (call: (reports: ErrorReports) => void): void => {
    void reporter().then((reports) => reports && call(reports))
  }
  win.__bevyErrorReports = {
    start: (config: ErrorReportsConfig) => forward((reports) => reports.start(config)),
    reports: (entries: EngineReport[]) => forward((reports) => reports.reports(entries)),
    crash: (report: CrashReport) => forward((reports) => reports.crash(report))
  }
}
