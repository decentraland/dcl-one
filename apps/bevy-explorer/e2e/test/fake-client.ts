// What `perf` opens, on an engine without a browser.
import { setTimeout as sleep } from 'node:timers/promises'
import type { DclDevClient } from '../driver/dcl-dev.ts'
import type { withClient } from '../profile/launch.ts'
import { FakeEngine } from './fake-engine.ts'

/** Stands in for the client that a command opens. It takes `openMs` to open. */
export function fakeTools({ openMs = 0, profile = '', replies = {} }: { openMs?: number; profile?: string; replies?: FakeEngine['replies'] } = {}): Pick<Parameters<typeof withClient>[0], 'openClient' | 'slots'> {
  const engine = new FakeEngine()
  Object.assign(engine.replies, replies)
  const client: DclDevClient = {
    ...engine.client,
    facts: { target: 'deployed', version: 'bevy-web-abc', optimized: null, versionChecked: false, browser: 'Chrome/159', convertedAssets: null, featureFlags: 'service', guest: 'new' },
    processes: async () => [],
    display: async () => ({ gpu: 'GPU', width: 1, height: 1, pixelRatio: 1 }),
    screenshot: async () => Buffer.alloc(0),
    trace: () => Promise.reject(new Error('there is no browser to trace')),
    liveObjects: () => Promise.reject(new Error('there is no browser to read')),
    redact: (text) => text
  }
  return {
    slots: async () => ({ port: 1, profile, guestKey: '', reused: false, serve: (start) => start(1), release: async () => {} }),
    openClient: async ({ signal }) => (await sleep(openMs, undefined, { signal }), client)
  }
}
