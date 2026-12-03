export type { BugReport, BugReportResult, BugReportSource } from '../engine/generated/index'

/** Public support accepts bug reports without repository access. */
export function bugReportUrl(): string {
  return 'https://decentraland.org/help/'
}

/** Sentry's limit on a feedback message, which the engine enforces too. */
export const BUG_REPORT_MESSAGE_MAX = 4096
/** The longest email address there is; the engine refuses a longer contact. */
export const BUG_REPORT_CONTACT_MAX = 254

/** A plausible email: something, an at sign, a host with a dot, no spaces. The team only reads
 *  it; the engine applies the same check (`crates/analytics/src/bug_report.rs`). */
export function isContactEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@.][^\s@]*\.[^\s@]+$/.test(value)
}
