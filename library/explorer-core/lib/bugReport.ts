import type { BugReport, BugReportResult } from '../engine/generated/index'

export type { BugReport, BugReportResult, BugReportSource } from '../engine/generated/index'

/** Public support accepts bug reports without repository access. */
export function bugReportUrl(): string {
  return 'https://decentraland.org/help/'
}

/** Sentry's limit on a feedback message, which the engine's `/bug_report` enforces too. */
export const BUG_REPORT_MESSAGE_MAX = 4096
/** The longest email address there is; the engine refuses a longer contact. */
export const BUG_REPORT_CONTACT_MAX = 254

/** A plausible email: something, an at sign, a host with a dot. The team only reads it. */
export function isContactEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

/** The engine command that sends `report`: the console splits a line on whitespace, so the JSON
 *  travels as one base64 token of its UTF-8 bytes. */
export function bugReportCommand(report: BugReport): string {
  const bytes = new TextEncoder().encode(JSON.stringify(report))
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return `/bug_report ${btoa(binary)}`
}

const isResult = (value: unknown): value is BugReportResult => {
  const v = value as { status?: unknown; id?: unknown; reason?: unknown } | null
  if (v == null || typeof v !== 'object') return false
  if (v.status === 'sent') return typeof v.id === 'string'
  return (v.status === 'refused' || v.status === 'failed') && typeof v.reason === 'string'
}

/** Sends `report` through the engine console and resolves with the engine's answer. An engine that
 *  cannot be asked, or an answer that is not one, is a failure worth another try. */
export async function sendBugReport(run: (line: string) => Promise<string>, report: BugReport): Promise<BugReportResult> {
  let reply: string
  try {
    reply = await run(bugReportCommand(report))
  } catch (error) {
    return { status: 'failed', reason: String(error) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(reply)
  } catch {
    parsed = null
  }
  return isResult(parsed) ? parsed : { status: 'failed', reason: `unexpected reply: ${reply}` }
}
