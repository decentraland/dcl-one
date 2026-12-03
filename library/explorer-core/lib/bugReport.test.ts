import { describe, expect, it, vi } from 'vitest'
import { bugReportCommand, isContactEmail, sendBugReport, type BugReport } from './bugReport'

const report: BugReport = { message: 'fell through the floor at ñ', contact: 'player@example.com', includeLogs: true, source: 'system' }

// The engine reads the payload as one base64 token of UTF-8 JSON (crates/analytics/src/bug_report.rs).
const decode = (line: string): unknown => {
  const [command, token, ...rest] = line.split(' ')
  expect(command).toBe('/bug_report')
  expect(rest).toEqual([])
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token), (c) => c.charCodeAt(0))))
}

describe('bug report', () => {
  it('travels as one base64 token of its UTF-8 JSON', () => {
    expect(decode(bugReportCommand(report))).toEqual(report)
  })

  it("resolves with the engine's answer, and any other reply or a dead console as a failure", async () => {
    const run = vi.fn(async (_line: string) => '{"status":"sent","id":"abc"}')
    await expect(sendBugReport(run, report)).resolves.toEqual({ status: 'sent', id: 'abc' })
    expect(decode(run.mock.calls[0][0])).toEqual(report)
    await expect(sendBugReport(async () => '{"status":"refused","reason":"no destination"}', report)).resolves.toEqual({
      status: 'refused',
      reason: 'no destination'
    })
    for (const reply of ['queued', '{}', '{"status":"sent"}']) {
      await expect(sendBugReport(async () => reply, report)).resolves.toMatchObject({ status: 'failed' })
    }
    await expect(sendBugReport(() => Promise.reject(new Error('Engine console unavailable')), report)).resolves.toEqual({
      status: 'failed',
      reason: 'Error: Engine console unavailable'
    })
  })

  it.each([
    ['player@example.com', true],
    ['a@b.co', true],
    ['player', false],
    ['player@example', false],
    ['two words@example.com', false]
  ])('takes %s as an email: %s', (value, ok) => {
    expect(isContactEmail(value)).toBe(ok)
  })
})
