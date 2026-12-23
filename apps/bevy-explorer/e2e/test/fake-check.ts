// `perf check` in a process of its own, on an engine without a browser: `node test/fake-check.ts
// <scenario file> <results folder>`.
import { launch, loadScenario } from '../profile/cli.ts'
import { fakeTools } from './fake-client.ts'

const [file, out] = process.argv.slice(2)
const options = { command: 'check', file: file!, params: {}, fresh: false, headless: true } as Parameters<typeof launch>[0]
const launched = await launch({ ...options, ...fakeTools() }, await loadScenario(file!), {}, out!)
process.exit(launched?.error === undefined ? 0 : 1)
