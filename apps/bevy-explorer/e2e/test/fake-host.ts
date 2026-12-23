// The process behind a session, on an engine without a browser: `node test/fake-host.ts <options> [ms
// it takes to open] [profile folder]`.
import { host, type HostOptions } from '../profile/session-host.ts'
import { fakeTools } from './fake-client.ts'

const [options, openMs = '0', profile = ''] = process.argv.slice(2)
const replies = {
  // the engine's memory goes by a name that this tool does not know
  performance_state: JSON.stringify({ fps: 60, engineMemoryMB: 400, entityCount: 9, sampling: { status: 'sampling' }, snapshot: null, cpuFrameTimes: null }),
  content_request_state: JSON.stringify({ success: 1, cached: 2, failed: 0, bytes: 0 }),
  bevy_variants: JSON.stringify({ loadsByKind: null }),
  avatar_state: '[]',
  texture_cache_state: JSON.stringify({ count: 1, bytes: 1024 })
}

process.exit(await host(JSON.parse(options!) as HostOptions, fakeTools({ openMs: Number(openMs), profile, replies })))
