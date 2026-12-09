// DOMAIN: error reports to Sentry from the web page, through the real browser SDK with its transport on a
// fake fetch: what leaves the page, and when. No test talks to the network.

import { flush, getClient, getCurrentScope, getIsolationScope } from '@sentry/browser'
import { describe, expect, it, vi } from 'vitest'
import { createErrorReports } from '../lib/errorReports'
import { createBrowserSdk } from '../lib/errorReportsSdk'

const CONFIG = { dsn: 'https://publickey@o0.ingest.example.test/1', release: 'bevy-web-1.2.3', environment: 'dev', consent: false }

type Sent = { url: string; items: Array<{ header: { type: string }; payload: Record<string, unknown> }> }

/** A fetch that answers every request with 200. */
const fakeFetch = () => vi.fn(async (_url: string, _init: { body: string }) => ({ status: 200, headers: { get: () => null } }))

/** The envelopes the transport handed to fetch, each line parsed. */
function sentEnvelopes(send: ReturnType<typeof fakeFetch>): Sent[] {
  return send.mock.calls.map(([url, init]) => {
    const [, ...lines] = init.body.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    const items = []
    for (let i = 0; i + 1 < lines.length; i += 2) items.push({ header: lines[i] as { type: string }, payload: lines[i + 1] as Record<string, unknown> })
    return { url, items }
  })
}

const pageError = (reports: ReturnType<typeof createErrorReports>, message: string): void => {
  const error = new Error(message)
  error.stack = `Error: ${message}\n    at run (https://example.test/assets/index.js:1:1)`
  reports.pageError({ kind: 'onerror', error })
}

describe('error reports through the browser SDK', () => {
  it('sends nothing before the terms, then only the session until a crash, which carries the breadcrumbs', async () => {
    const send = fakeFetch()
    const reports = createErrorReports(createBrowserSdk(send as unknown as typeof fetch))
    reports.start(CONFIG)
    reports.reports([
      { kind: 'tags', tags: { session_id: 's', wallet: '0xabc', 'current_scene.name': 'Plaza' } },
      { kind: 'breadcrumb', level: 'warning', category: 'ipfs', message: 'slow', timestamp: 100 }
    ])
    pageError(reports, 'before the terms')
    reports.crash({ message: 'stalled', source: 'watchdog', reports: [] })
    await flush(1000)
    expect(send).not.toHaveBeenCalled()

    // an engine error line is a breadcrumb: with the terms accepted it still sends no event
    reports.reports([
      { kind: 'consent', consent: true },
      { kind: 'breadcrumb', level: 'error', category: 'ipfs', message: 'boom', timestamp: 101 }
    ])
    await flush(1000)
    const quiet = sentEnvelopes(send).flatMap((envelope) => envelope.items)
    expect(quiet.map((item) => item.header.type)).toEqual(['session'])
    expect(quiet[0]?.payload).toMatchObject({ init: true, attrs: { release: 'bevy-web-1.2.3', environment: 'dev' } })

    pageError(reports, 'after the terms wss://h.example/r?access_token=SECRET1')
    await flush(1000)

    const items = sentEnvelopes(send).flatMap((envelope) => envelope.items)
    expect(sentEnvelopes(send).every((envelope) => envelope.url.startsWith('https://o0.ingest.example.test/'))).toBe(true)
    // the session announces itself once, then is updated as the error is counted in it
    expect(items.filter((item) => item.header.type === 'event')).toHaveLength(1)
    expect(items.filter((item) => item.header.type === 'session' && item.payload.init === true)).toHaveLength(1)
    expect(items.every((item) => ['event', 'session'].includes(item.header.type))).toBe(true)

    const page = items.find((item) => item.header.type === 'event')!.payload as Record<string, any>
    expect(page.exception.values[0].value).toBe('after the terms wss://h.example/r?access_token=REDACTED')
    expect(page.tags).toMatchObject({ session_id: 's', wallet: '0xabc', 'current_scene.name': 'Plaza' })
    // the breadcrumbs from before the terms and after go with the first event, with no others of the SDK's own
    expect(page.breadcrumbs.map((crumb: { message: string }) => crumb.message)).toEqual(['slow', 'before the terms', 'stalled', 'boom'])

    const body = JSON.stringify(items)
    expect(body).not.toContain('SECRET1')
    for (const field of ['"request"', '"user"', '"server_name"']) expect(body).not.toContain(field)
  })

  it('reports a panic as an unhandled fatal error with its stack, and marks the session unhandled', async () => {
    const send = fakeFetch()
    const reports = createErrorReports(createBrowserSdk(send as unknown as typeof fetch))
    reports.start({ ...CONFIG, consent: true })
    reports.reports([
      { kind: 'breadcrumb', level: 'error', category: 'ipfs', message: 'before the panic', timestamp: 100 },
      { kind: 'panic', message: 'panicked at src/lib.rs:5:9', stack: 'Error\n    at engine_run (https://cdn.example.test/engine/pkg/webgpu_build.js:10:5)' }
    ])
    await flush(1000)
    const events = sentEnvelopes(send).flatMap((envelope) => envelope.items).filter((item) => item.header.type === 'event').map((item) => item.payload) as Array<Record<string, any>>
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ level: 'fatal', tags: { category: 'panic' } })
    // the first test's breadcrumbs stay on the global scope; this panic's own is the last
    expect(events[0]!.breadcrumbs.at(-1)).toMatchObject({ message: 'before the panic', level: 'error', category: 'ipfs' })
    const exception = events[0]!.exception.values[0]
    expect(exception).toMatchObject({ type: 'panic', value: 'panicked at src/lib.rs:5:9', mechanism: { type: 'panic', handled: false } })
    expect(exception.stacktrace.frames.at(-1)).toMatchObject({ function: 'engine_run' })
    const sessions = sentEnvelopes(send).flatMap((envelope) => envelope.items).filter((item) => item.header.type === 'session')
    expect(sessions.at(-1)?.payload).toMatchObject({ status: 'unhandled' })
  })

  it('keeps two reporters apart: each sends to its own project, with its own tags and breadcrumbs, and the SDK globals stay empty', async () => {
    const sendA = fakeFetch()
    const sendB = fakeFetch()
    const a = createErrorReports(createBrowserSdk(sendA as unknown as typeof fetch))
    const b = createErrorReports(createBrowserSdk(sendB as unknown as typeof fetch))
    a.start({ ...CONFIG, dsn: 'https://keya@o0.ingest.example.test/1', consent: true })
    b.start({ ...CONFIG, dsn: 'https://keyb@o0.ingest.example.test/2', consent: true })
    a.reports([{ kind: 'tags', tags: { wallet: '0xaaa' } }, { kind: 'breadcrumb', level: 'info', category: 'engine', message: 'only in a', timestamp: 1 }])
    b.reports([{ kind: 'tags', tags: { session_id: 'sb' } }])
    pageError(a, 'from a')
    pageError(b, 'from b')
    await flush(1000)
    const events = (send: ReturnType<typeof fakeFetch>) =>
      sentEnvelopes(send).flatMap((envelope) => envelope.items.filter((item) => item.header.type === 'event').map((item) => ({ url: envelope.url, event: item.payload as Record<string, any> })))
    const fromA = events(sendA)
    const fromB = events(sendB)
    expect(fromA).toHaveLength(1)
    expect(fromB).toHaveLength(1)
    expect(fromA[0]!.url).toContain('/api/1/')
    expect(fromB[0]!.url).toContain('/api/2/')
    expect(fromA[0]!.event.tags).toEqual({ wallet: '0xaaa' })
    expect(fromB[0]!.event.tags).toEqual({ session_id: 'sb' })
    expect(JSON.stringify(fromB[0]!.event)).not.toContain('only in a')
    // nothing was written where the SDK keeps its own, which a third reporter would read
    expect(getClient()).toBeUndefined()
    for (const scope of [getIsolationScope(), getCurrentScope()]) {
      expect(scope.getScopeData().tags).toEqual({})
      expect(scope.getScopeData().breadcrumbs).toEqual([])
    }
  })
})
