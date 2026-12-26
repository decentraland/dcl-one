// What `perf` opens, on an engine without a browser.
import { setTimeout as sleep } from 'node:timers/promises'
import type { DclDevClient } from '../driver/dcl-dev.ts'
import type { Tools } from '../profile/launch.ts'
import { FakeEngine } from './fake-engine.ts'

/** What the engine answers a run that measures it. */
export const MEASURED = {
  performance_state: JSON.stringify({ fps: 60, engineMemoryMiB: 400, entityCount: 9, sampling: { status: 'sampling' }, snapshot: null, cpuFrameTimes: null }),
  content_request_state: JSON.stringify({ success: 1, cached: 2, failed: 0, bytes: 0 }),
  bevy_variants: JSON.stringify({ loadsByKind: null }),
  avatar_state: '[]',
  texture_cache_state: JSON.stringify({ count: 1, bytes: 1024 })
}

/** Stands in for the client that a command opens. It takes `openMs` to open. */
export function fakeTools({ openMs = 0, profile = '', replies = {} }: { openMs?: number; profile?: string; replies?: FakeEngine['replies'] } = {}): Tools {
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
