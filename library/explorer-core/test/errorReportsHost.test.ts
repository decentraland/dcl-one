// DOMAIN: the page's sink for the engine's error reports (boot.js calls it): the SDK loads on the first call, calls run in
// order, and the page's own errors are the Explorer's only where no other reporter claims the path. No test sends anything.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Sdk } from '../lib/errorReportsCommon'

const CONFIG = { dsn: 'https://publickey@o0.ingest.example.test/1', release: 'bevy-web-1.2.3', environment: 'dev', consent: true }

const { loaded, sdk } = vi.hoisted(() => {
  const calls: string[] = []
  const sdk = {
    start: (options: { dsn: string; release?: string }) => calls.push(`start ${options.dsn} ${options.release}`),
    failure: (failure: { value: string }) => calls.push(`failure ${failure.value}`),
    caught: (error: unknown) => calls.push(`caught ${(error as Error).message}`),
    breadcrumb: () => undefined,
    setTags: (tags: Record<string, string | undefined>) => calls.push(`tags ${Object.keys(tags).join(',')}`),
    startSession: () => calls.push('session')
  }
  return { loaded: { count: 0 }, sdk: Object.assign(sdk, { calls }) }
})

vi.mock('../lib/errorReportsSdk', () => {
  loaded.count += 1
  return { browserSdk: sdk as unknown as Sdk }
})

/** A window of its own: one registry per document, and a path the test sets. */
function pageWindow(pathname: string) {
  const target = new EventTarget()
  return Object.assign(target, { location: { pathname } }) as unknown as Window
}

const throwOn = (win: Window, message: string): void => {
  const error = new Error(message)
  win.dispatchEvent(Object.assign(new Event('error'), { error, message, filename: 'https://example.test/a.js', lineno: 1, colno: 1 }))
}

// a fresh copy of the modules per test, so the SDK's load and the page's handlers start from nothing
async function modules() {
  vi.resetModules()
  const [host, pageErrors] = await Promise.all([import('../lib/errorReportsHost'), import('../lib/pageErrors')])
  return { installErrorReports: host.installErrorReports, addPageErrorSink: pageErrors.addPageErrorSink }
}

beforeEach(() => {
  sdk.calls.length = 0
  loaded.count = 0
})

describe('the page sink for error reports', () => {
  it('loads no SDK until the engine says the build reports', async () => {
    const { installErrorReports } = await modules()
    const win = pageWindow('/play/app.html')
    installErrorReports(win)
    expect(win.__bevyErrorReports).toBeDefined()
    throwOn(win, 'before the engine started')
    expect(loaded.count).toBe(0)
  })

  it('starts the SDK with the engine release, and takes the reports that follow in order', async () => {
    const { installErrorReports } = await modules()
    const win = pageWindow('/play/app.html')
    installErrorReports(win)
    win.__bevyErrorReports!.start(CONFIG)
    win.__bevyErrorReports!.reports([{ kind: 'tags', tags: { session_id: 's' } }])
    win.__bevyErrorReports!.crash({ message: 'stalled', source: 'watchdog', reports: [] })
    await expect.poll(() => sdk.calls.length).toBe(4)
    expect(sdk.calls).toEqual([`start ${CONFIG.dsn} bevy-web-1.2.3`, 'session', 'tags session_id', 'failure stalled'])
  })

  it("reports the page's uncaught error once started, and any path no other reporter claims", async () => {
    const { installErrorReports } = await modules()
    const win = pageWindow('/')
    installErrorReports(win)
    win.__bevyErrorReports!.start({ ...CONFIG, consent: false })
    throwOn(win, 'in the explorer')
    await expect.poll(() => sdk.calls.includes('caught in the explorer')).toBe(true)
  })

  it('leaves a path another reporter claims to that reporter', async () => {
    const { installErrorReports, addPageErrorSink } = await modules()
    const win = pageWindow('/shop')
    installErrorReports(win)
    const other = vi.fn()
    addPageErrorSink(win, { owns: (pathname) => pathname.startsWith('/shop'), report: other })
    win.__bevyErrorReports!.start(CONFIG)
    throwOn(win, 'on a page of the site')
    expect(other).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    expect(sdk.calls.some((call) => call.startsWith('caught'))).toBe(false)
  })
})
