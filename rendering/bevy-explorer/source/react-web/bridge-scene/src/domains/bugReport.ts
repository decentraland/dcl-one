// Bug reports: the HUD's form, sent to Sentry User Feedback by the engine (`SystemApi::SendBugReport`)
// and its answer returned. An engine without the method can never send one, so it answers `refused`;
// one that throws answers `failed`.
//   from: BevyApi.sendBugReport.
import type { BugReportResult } from '@explorer-core/engine/generated'
import { BevyApi } from '../bevy-api'
import type { Ctx } from '../bridge'

export function registerBugReport(ctx: Ctx): void {
  ctx.on('sendBugReport', async (msg) => {
    try {
      const result: BugReportResult = (await BevyApi.sendBugReport?.(msg.report)) ?? { status: 'refused', reason: 'this engine cannot send bug reports' }
      ctx.send({ kind: 'bugReportResult', requestId: msg.requestId, result })
    } catch (e) {
      console.error('[bugReport] send failed', e)
      ctx.send({ kind: 'bugReportResult', requestId: msg.requestId, result: { status: 'failed', reason: String(e) } })
    }
  })
}
