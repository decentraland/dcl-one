export type { BugReport, BugReportResult, BugReportSource } from '../engine/generated/index'
export { BUG_REPORT_CONTACT_MAX, BUG_REPORT_MESSAGE_MAX, BUG_REPORT_SEND_MAX_MS } from '../engine/generated/index'

/** Public support accepts bug reports without repository access. */
export function bugReportUrl(): string {
  return 'https://decentraland.org/help/'
}
