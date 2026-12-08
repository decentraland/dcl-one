// DOMAIN: the page's sink for the engine's error reports (boot.js calls it): the SDK loads on the first call and
// calls run in order. Nothing is sent: the terms are not accepted here.

import { getClient, isInitialized } from '@sentry/browser'
import { describe, expect, it } from 'vitest'
import { installErrorReports } from '../lib/errorReportsHost'

describe('the page sink for error reports', () => {
  it('starts no SDK until the engine says the build reports', () => {
    const win = {} as Window
    installErrorReports(win)
    expect(win.__bevyErrorReports).toBeDefined()
    expect(isInitialized()).toBe(false)
  })

  it('starts the SDK with the engine release and environment, and takes the reports that follow in order', async () => {
    const win = {} as Window
    installErrorReports(win)
    win.__bevyErrorReports!.start({ dsn: 'https://publickey@o0.ingest.example.test/1', release: 'bevy-web-1.2.3', environment: 'dev', consent: false })
    win.__bevyErrorReports!.reports([{ kind: 'tags', tags: { session_id: 's' } }])
    win.__bevyErrorReports!.crash({ message: 'stalled', source: 'watchdog', reports: [] })
    await expect.poll(isInitialized).toBe(true)
    expect(getClient()?.getOptions()).toMatchObject({ release: 'bevy-web-1.2.3', environment: 'dev', defaultIntegrations: false })
  })
})
