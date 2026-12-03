import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { BugReport, BugReportResult } from '@explorer-core/engine/generated'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

const api = vi.hoisted(() => ({
  BevyApi: {} as { sendBugReport?: (report: BugReport) => Promise<BugReportResult> }
}))
vi.mock('../../bridge-scene/src/bevy-api', () => api)

const { registerBugReport } = await import('../../bridge-scene/src/domains/bugReport')

type Handler = (msg: PageToScene) => Promise<void>

function start(): { sent: SceneToPage[]; ask: (msg: PageToScene) => Promise<void> } {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Handler>()
  const ctx = { send: (m: SceneToPage) => sent.push(m), on: (kind: string, h: Handler) => handlers.set(kind, h), push: () => {} } as unknown as Ctx
  registerBugReport(ctx)
  return { sent, ask: async (msg) => handlers.get(msg.kind)?.(msg) }
}

const report: BugReport = { message: 'stuck in a wall', includeSessionDetails: true, source: 'system' }

beforeEach(() => {
  api.BevyApi.sendBugReport = undefined
})

describe('bridge bug report', () => {
  it("hands the report to the engine and returns the engine's answer", async () => {
    api.BevyApi.sendBugReport = vi.fn(async () => ({ status: 'sent' as const, id: 'e1' }))
    const { sent, ask } = start()
    await ask({ kind: 'sendBugReport', requestId: 3, report })
    expect(api.BevyApi.sendBugReport).toHaveBeenCalledWith(report)
    expect(sent).toEqual([{ kind: 'bugReportResult', requestId: 3, result: { status: 'sent', id: 'e1' } }])
  })

  it('refuses when the engine has no way to send one, since trying again cannot help', async () => {
    const { sent, ask } = start()
    await ask({ kind: 'sendBugReport', requestId: 4, report })
    expect(sent).toEqual([{ kind: 'bugReportResult', requestId: 4, result: { status: 'refused', reason: 'this engine cannot send bug reports' } }])
  })

  it('answers failed when the engine throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    api.BevyApi.sendBugReport = vi.fn(async () => {
      throw new Error('op failed')
    })
    const { sent, ask } = start()
    await ask({ kind: 'sendBugReport', requestId: 5, report })
    expect(sent).toEqual([{ kind: 'bugReportResult', requestId: 5, result: { status: 'failed', reason: 'Error: op failed' } }])
  })
})
