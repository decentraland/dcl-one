// DOMAIN: error reports to Sentry from the web page, through the real browser SDK with its transport on a
// fake fetch: what leaves the page, and when. No test talks to the network.

import { flush } from '@sentry/browser'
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

const pageError = (message: string): void => {
  const onerror = window.onerror as (message: string, file: string, line: number, column: number, error: Error) => void
  onerror(message, 'https://example.test/assets/index.js', 1, 1, new Error(message))
}

describe('error reports through the browser SDK', () => {
  it('sends nothing before the terms are accepted, then the session and what the engine and the page report', async () => {
    const send = fakeFetch()
    const reports = createErrorReports(createBrowserSdk(send as unknown as typeof fetch))
    reports.start(CONFIG)
    reports.reports([
      { kind: 'tags', tags: { session_id: 's', wallet: '0xabc', 'current_scene.name': 'Plaza' } },
      { kind: 'breadcrumb', level: 'warning', category: 'ipfs', message: 'slow', timestamp: 100 }
    ])
    pageError('before the terms')
    reports.crash({ message: 'stalled', source: 'watchdog', reports: [] })
    await flush(1000)
    expect(send).not.toHaveBeenCalled()

    reports.reports([
      { kind: 'consent', consent: true },
      { kind: 'event', category: 'ipfs', logger: 'ipfs::loader', message: 'boom wss://h.example/r?access_token=SECRET1' }
    ])
    pageError('after the terms')
    await flush(1000)

    const items = sentEnvelopes(send).flatMap((envelope) => envelope.items)
    expect(sentEnvelopes(send).every((envelope) => envelope.url.startsWith('https://o0.ingest.example.test/'))).toBe(true)
    // the session announces itself once, then is updated as errors are counted in it
    expect(items.filter((item) => item.header.type === 'event')).toHaveLength(2)
    expect(items.filter((item) => item.header.type === 'session' && item.payload.init === true)).toHaveLength(1)
    expect(items.find((item) => item.header.type === 'session')?.payload).toMatchObject({ attrs: { release: 'bevy-web-1.2.3', environment: 'dev' } })
    expect(items.every((item) => ['event', 'session'].includes(item.header.type))).toBe(true)

    const events = items.filter((item) => item.header.type === 'event').map((item) => item.payload)
    const engine = events.find((event) => event.message !== undefined) as Record<string, any>
    expect(engine).toMatchObject({ level: 'error', logger: 'ipfs::loader', release: 'bevy-web-1.2.3', environment: 'dev' })
    expect(engine.tags).toMatchObject({ category: 'ipfs', session_id: 's', wallet: '0xabc', 'current_scene.name': 'Plaza' })
    // the breadcrumb from before the terms goes with the first event, with no others of the SDK's own
    expect(engine.breadcrumbs.map((crumb: { message: string }) => crumb.message)).toEqual(['slow', 'before the terms', 'stalled'])
    const page = events.find((event) => event.exception !== undefined) as Record<string, any>
    expect(page.exception.values[0].value).toBe('after the terms')
    expect(page.tags).toMatchObject({ session_id: 's' })

    const body = JSON.stringify(items)
    expect(body).not.toContain('SECRET1')
    for (const field of ['"request"', '"user"', '"server_name"']) expect(body).not.toContain(field)
  })

  it('reports a panic as an unhandled fatal error with its stack, and marks the session unhandled', async () => {
    const send = fakeFetch()
    const reports = createErrorReports(createBrowserSdk(send as unknown as typeof fetch))
    reports.start({ ...CONFIG, consent: true })
    reports.reports([
      { kind: 'panic', message: 'panicked at src/lib.rs:5:9', stack: 'Error\n    at engine_run (https://cdn.example.test/engine/pkg/webgpu_build.js:10:5)' }
    ])
    await flush(1000)
    const events = sentEnvelopes(send).flatMap((envelope) => envelope.items).filter((item) => item.header.type === 'event').map((item) => item.payload) as Array<Record<string, any>>
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ level: 'fatal', tags: { category: 'panic' } })
    const exception = events[0]!.exception.values[0]
    expect(exception).toMatchObject({ type: 'panic', value: 'panicked at src/lib.rs:5:9', mechanism: { type: 'panic', handled: false } })
    expect(exception.stacktrace.frames.at(-1)).toMatchObject({ function: 'engine_run' })
    const sessions = sentEnvelopes(send).flatMap((envelope) => envelope.items).filter((item) => item.header.type === 'session')
    expect(sessions.at(-1)?.payload).toMatchObject({ status: 'unhandled' })
  })
})
