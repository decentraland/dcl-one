// The process behind a session, on an engine without a browser: `node test/fake-host.ts <options> [ms
// it takes to open] [profile folder]`.
import { host, type HostOptions } from '../profile/session-host.ts'
import { fakeTools, MEASURED } from './fake-client.ts'

const [options, openMs = '0', profile = ''] = process.argv.slice(2)
// the engine's memory goes by a name that this tool does not know
const replies = { ...MEASURED, performance_state: MEASURED.performance_state.replace('engineMemoryMiB', 'engineMemoryMB') }

process.exit(await host(JSON.parse(options!) as HostOptions, fakeTools({ openMs: Number(openMs), profile, replies })))
