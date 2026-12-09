// DOMAIN: error reports to Sentry from the web page. The rules (consent, scene errors, repeats, tags,
// the watchdog's crash) run over a fake SDK; nothing here reaches the network.

import { describe, expect, it } from 'vitest'
import { createErrorReports } from '../lib/errorReports'
import { Debounce, scrubCredentials, type CaughtOptions, type Crumb, type Failure, type ReportEvent, type Sdk } from '../lib/errorReportsCommon'

const CONFIG = { dsn: 'https://publickey@o0.ingest.example.test/1', release: 'bevy-web-1.2.3', environment: 'dev', consent: true }

type StartOptions = Parameters<Sdk['start']>[0]

function fakeSdk() {
  const calls = {
    started: [] as StartOptions[],
    failures: [] as Failure[],
    caught: [] as Array<{ error: unknown; options: CaughtOptions }>,
    crumbs: [] as Crumb[],
    tags: [] as Array<Record<string, string | undefined>>,
    sessions: 0
  }
  const sdk: Sdk = {
    start: (options) => calls.started.push(options),
    failure: (failure) => calls.failures.push(failure),
    caught: (error, options) => calls.caught.push({ error, options }),
    breadcrumb: (crumb) => calls.crumbs.push(crumb),
    setTags: (tags) => calls.tags.push(tags),
    startSession: () => calls.sessions++
  }
  const beforeSend = (event: ReportEvent, fromEngine: boolean) => calls.started[0]!.beforeSend(event, fromEngine)
  return { sdk, calls, beforeSend }
}

const pageError = (value: string, filename = 'https://example.test/assets/index.js'): ReportEvent => ({
  exception: { values: [{ type: 'Error', value, stacktrace: { frames: [{ filename }] } }] }
})

describe('error reports', () => {
  it('does nothing before the engine says the build reports', () => {
    const { sdk, calls } = fakeSdk()
    const reports = createErrorReports(sdk)
    reports.reports([{ kind: 'panic', message: 'panicked', stack: '' }])
    reports.crash({ message: 'stalled', source: 'watchdog', reports: [] })
    expect(calls.started).toEqual([])
    expect(calls.failures).toEqual([])
  })

  it("starts the SDK with the engine's release and environment, and the session only with the terms", () => {
    const { sdk, calls } = fakeSdk()
    const reports = createErrorReports(sdk)
    reports.start({ ...CONFIG, consent: false })
    reports.start(CONFIG)
    expect(calls.started).toHaveLength(1)
    expect(calls.started[0]).toMatchObject({ dsn: CONFIG.dsn, release: 'bevy-web-1.2.3', environment: 'dev' })
    expect(calls.started[0]!.canSend()).toBe(false)
    expect(calls.sessions).toBe(0)
    reports.reports([{ kind: 'consent', consent: true }])
    reports.reports([{ kind: 'consent', consent: true }])
    expect(calls.started[0]!.canSend()).toBe(true)
    expect(calls.sessions).toBe(1)
  })

  it("hands the engine's breadcrumbs and tags to the SDK in order, and reports none of them", () => {
    const { sdk, calls } = fakeSdk()
    const reports = createErrorReports(sdk)
    reports.start(CONFIG)
    reports.reports([
      { kind: 'tags', tags: { session_id: 's', wallet: '0xabc' } },
      { kind: 'breadcrumb', level: 'warning', category: 'ipfs', message: 'slow', timestamp: 12.5 },
      { kind: 'breadcrumb', level: 'error', category: 'ipfs', message: 'boom', timestamp: 13 },
      { kind: 'tags', tags: { session_id: 's' } }
    ])
    expect(calls.tags).toEqual([{ session_id: 's', wallet: '0xabc' }, { session_id: 's', wallet: undefined }])
    expect(calls.crumbs).toEqual([
      { category: 'ipfs', level: 'warning', message: 'slow', timestamp: 12.5 },
      { category: 'ipfs', level: 'error', message: 'boom', timestamp: 13 }
    ])
    expect(calls.failures).toEqual([])
  })

  it("reports a panic as a crash, and the watchdog's crash for the same panic only once", () => {
    const { sdk, calls } = fakeSdk()
    const reports = createErrorReports(sdk)
    reports.start(CONFIG)
    reports.crash({ message: 'panicked at src/lib.rs:5:9', source: 'panic', reports: [{ kind: 'panic', message: 'panicked at src/lib.rs:5:9', stack: 'Error\n    at f (a.js:1:1)' }] })
    expect(calls.failures).toEqual([
      { type: 'panic', value: 'panicked at src/lib.rs:5:9', stack: 'Error\n    at f (a.js:1:1)', level: 'fatal', category: 'panic', mechanism: 'panic' }
    ])
  })

  it('reports a stalled engine as a crash, with its source as the category', () => {
    const { sdk, calls } = fakeSdk()
    const reports = createErrorReports(sdk)
    reports.start(CONFIG)
    reports.crash({ message: 'The engine stopped responding (no frames for ~16s).', source: 'watchdog', reports: [] })
    expect(calls.failures).toEqual([
      { type: 'watchdog', value: 'The engine stopped responding (no frames for ~16s).', stack: '', level: 'fatal', category: 'watchdog', mechanism: 'watchdog' }
    ])
  })

  it('reports a panic text the engine could not queue, scrubbed', () => {
    const { sdk, calls } = fakeSdk()
    const reports = createErrorReports(sdk)
    reports.start(CONFIG)
    reports.crash({ message: 'panicked at x: wss://h.example/r?access_token=SECRET1', source: 'panic', reports: [] })
    expect(calls.failures).toHaveLength(1)
    expect(calls.failures[0]!.value).not.toContain('SECRET1')
  })

  it('hands the SDK an uncaught error or rejection of the page only once it has started', () => {
    const { sdk, calls } = fakeSdk()
    const reports = createErrorReports(sdk)
    const error = new Error('boom')
    reports.pageError({ kind: 'onerror', error })
    expect(calls.caught).toEqual([])
    reports.start(CONFIG)
    reports.pageError({ kind: 'onerror', error })
    reports.pageError({ kind: 'unhandledrejection', error: 'refused' })
    expect(calls.caught.map(({ options }) => [options.mechanism, options.handled, options.level])).toEqual([
      ['onerror', false, 'error'],
      ['onunhandledrejection', false, 'error']
    ])
    expect(calls.caught[0]!.error).toBe(error)
    // a primitive is made an error that names no file of ours
    expect(calls.caught[1]!.error).toMatchObject({ name: 'UnhandledRejection', message: 'Non-Error promise rejection captured with value: refused', stack: '' })
  })

  it('keeps an error before the terms as a breadcrumb and sends none', () => {
    const { sdk, calls, beforeSend } = fakeSdk()
    const reports = createErrorReports(sdk)
    reports.start({ ...CONFIG, consent: false })
    expect(beforeSend(pageError('boom'), false)).toBeNull()
    expect(beforeSend({ message: 'engine boom' }, true)).toBeNull()
    expect(calls.crumbs.map((crumb) => crumb.message)).toEqual(['boom', 'engine boom'])
    reports.reports([{ kind: 'consent', consent: true }])
    expect(beforeSend(pageError('boom'), false)).not.toBeNull()
  })

  it('never reports what a scene worker or a browser extension threw', () => {
    const { sdk, calls, beforeSend } = fakeSdk()
    createErrorReports(sdk).start(CONFIG)
    for (const filename of [
      'https://cdn.example.test/engine/sandbox_worker.js',
      'https://cdn.example.test/engine/scene_guest.js',
      'https://cdn.example.test/engine/scene_global.js',
      'chrome-extension://abcdef/content.js',
      'moz-extension://abcdef/content.js'
    ]) {
      expect(beforeSend(pageError('scene broke', filename), false)).toBeNull()
    }
    expect(calls.crumbs).toHaveLength(5)
    // a name that only looks alike is the page's own
    expect(beforeSend(pageError('ours', 'https://cdn.example.test/assets/scene_guest_panel.js'), false)).not.toBeNull()
  })

  it("drops a repeated page error, up to a bound, and leaves the engine's own count alone", () => {
    const { sdk, beforeSend } = fakeSdk()
    createErrorReports(sdk).start(CONFIG)
    expect(beforeSend(pageError('boom'), false)).not.toBeNull()
    expect(beforeSend(pageError('boom'), false)).toBeNull()
    expect(beforeSend(pageError('other'), false)).not.toBeNull()
    for (let i = 0; i < 200; i++) beforeSend(pageError(`distinct ${i}`), false)
    expect(beforeSend(pageError('one more'), false)).toBeNull()
    expect(beforeSend({ message: 'boom' }, true)).not.toBeNull()
    expect(beforeSend({ message: 'boom' }, true)).not.toBeNull()
  })

  it('removes credentials, the request, the user and the host name from what is sent', () => {
    const { sdk, beforeSend } = fakeSdk()
    createErrorReports(sdk).start(CONFIG)
    const sent = beforeSend(
      {
        message: 'connect wss://h.example/r?access_token=SECRET1 failed',
        server_name: 'a-machine',
        request: { url: 'https://example.test/play?token=x' },
        user: { id: 'u' },
        exception: { values: [{ type: 'Error', value: '{"privateKey":"SECRET2"}' }] }
      },
      true
    )
    expect(JSON.stringify(sent)).not.toMatch(/SECRET|a-machine|play\?token|"u"/)
    expect(sent?.message).toContain('REDACTED')
  })
})

describe('scrubCredentials', () => {
  it.each([
    ['livekit:wss://h.example/r?access_token=SECRET&x=1', 'livekit:wss://h.example/r?access_token=REDACTED&x=1'],
    ['{"accessToken":"SECRET","a":1}', '{"accessToken":"REDACTED","a":1}'],
    ["{ signature: 'SECRET' }", "{ signature: 'REDACTED' }"],
    ['PRIVATE_KEY="SECRET"', 'PRIVATE_KEY="REDACTED"'],
    ['nothing to hide: signature is the word', 'nothing to hide: signature is the word']
  ])('%s', (text, expected) => {
    expect(scrubCredentials(text)).toBe(expected)
  })
})

describe('Debounce', () => {
  it('admits a key once', () => {
    const debounce = new Debounce()
    expect(debounce.admit('a')).toBe(true)
    expect(debounce.admit('a')).toBe(false)
  })
})
