import { describe, it, expect, vi } from 'vitest'
import type { BugReport } from '@explorer-core/engine/generated'
import { renderSession, enterAsGuest } from '../harness'
import { BRIDGE_CALL_TIMEOUT_MS, BUG_REPORT_TIMEOUT_MS } from '../../features/session/useEngineSession'

// DOMAIN: the session's sendBugReport: one request to the bridge scene, answered by the requestId it was sent with,
// and a failure once the engine's worst-case send time has passed with no answer.
describe('session sendBugReport', () => {
  const report: BugReport = { message: 'The map froze', contact: 'jane.doe@example.com', includeSessionDetails: true, source: 'system' }

  it('sends the report as is and resolves with the reply that carries its requestId', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    const result = h.session().sendBugReport(report)
    const sent = h.driver.last('sendBugReport') as { requestId: number }
    expect(sent).toEqual({ kind: 'sendBugReport', requestId: sent.requestId, report })
    // Another request's reply doesn't settle this one.
    h.driver.emit({ kind: 'bugReportResult', requestId: sent.requestId + 99, result: { status: 'refused', reason: 'other' } })
    h.driver.emit({ kind: 'bugReportResult', requestId: sent.requestId, result: { status: 'sent', id: 'e1' } })
    await expect(result).resolves.toEqual({ status: 'sent', id: 'e1' })
  })

  it('waits past the ordinary bridge timeout, fails after its own, and ignores a late answer', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled: unknown = null
      const result = h.session().sendBugReport(report).then((r) => (settled = r))
      const sent = h.driver.last('sendBugReport') as { requestId: number }
      vi.advanceTimersByTime(BRIDGE_CALL_TIMEOUT_MS)
      await Promise.resolve()
      expect(settled).toBeNull()
      vi.advanceTimersByTime(BUG_REPORT_TIMEOUT_MS - BRIDGE_CALL_TIMEOUT_MS)
      await result
      expect(settled).toEqual({ status: 'failed', reason: 'the engine did not answer' })
      h.driver.emit({ kind: 'bugReportResult', requestId: sent.requestId, result: { status: 'sent', id: 'late' } })
      expect(settled).toEqual({ status: 'failed', reason: 'the engine did not answer' })
    } finally {
      vi.useRealTimers()
    }
  })
})
