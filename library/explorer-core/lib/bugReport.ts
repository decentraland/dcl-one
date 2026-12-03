/** Public support accepts bug reports without repository access. */
export function bugReportUrl(): string {
  return 'https://decentraland.org/help/'
}

/** Sentry's limit on a feedback message, which the engine's `/bug_report` enforces too. */
export const BUG_REPORT_MESSAGE_MAX = 4096

/** The HUD entry a report was opened from. */
export type BugReportSource = 'system' | 'lobby' | 'loading' | 'debug'

export interface BugReport {
  message: string
  /** An email the team may answer to; omitted when empty. */
  contact?: string
  /** Attach the newest lines of the session's log. */
  includeLogs: boolean
  source: BugReportSource
}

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

/** Sends `report` through the engine console. Resolves with Sentry's event id; rejects with the
 *  engine's reason when the report did not reach Sentry. */
export async function sendBugReport(run: (line: string) => Promise<string>, report: BugReport): Promise<string> {
  const reply = await run(bugReportCommand(report))
  const eventId = (JSON.parse(reply) as { eventId?: unknown }).eventId
  if (typeof eventId !== 'string') throw new Error(`unexpected reply: ${reply}`)
  return eventId
}
