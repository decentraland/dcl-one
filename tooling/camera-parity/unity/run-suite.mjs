// Records a camera suite on a running unity-explorer build through its MCP server: for each level,
// set_camera_mode, then run_locomotion_suite once per frame rate (the recorder takes the frame
// rate from the scenario), waiting for each. Traces land where the analyzer reads them:
// <out>/<level>/unity/<id>__fps<N>__r<k>.jsonl.
//
//   node tooling/camera-parity/unity/run-suite.mjs --suite look|fov|<dir> --out <run dir>
//        [--levels first,third,drone] [--fps 60] [--repeats 2] [--spawn 64,0,52,0] [--port 8123]
//        [--input component|keyboard] [--dt real|fixed] [--only <id>[,...]]
//
// The client runs with --debug --mcp (see the README). It refuses to start while another suite
// runs, and never cancels one. Exit 0 when every suite completed without errors, 1 otherwise, 2 on
// bad arguments or no MCP server.
import path from 'node:path'
import { LEVELS, TRACK, levelsOf, loadSuite, log, parseArgs, sleep, writeSuiteAt } from '../common.mjs'

let id = 0
/** Call an MCP tool; returns its structured result, or throws with the tool's error text. */
async function mcp(port, name, args = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/unity-explorer-mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(120_000),
  })
  const text = await res.text()
  // a plain JSON body, or server-sent events whose data lines carry it
  const raw = text.trimStart().startsWith('{')
    ? text
    : text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('')
  const msg = JSON.parse(raw)
  if (msg.error) throw new Error(`${name}: ${msg.error.message ?? JSON.stringify(msg.error)}`)
  const result = msg.result ?? {}
  const content = result.content?.map((c) => c.text).join('\n') ?? ''
  if (result.isError) throw new Error(`${name}: ${content}`)
  if (result.structuredContent) return result.structuredContent
  try {
    return JSON.parse(content)
  } catch {
    return content
  }
}

const status = (port, waitSec = 0) => mcp(port, 'get_locomotion_status', { waitSec })

async function runSuite(port, args) {
  const started = await mcp(port, 'run_locomotion_suite', args)
  log({ started: started.runId ?? started, suite: args.suite })
  for (;;) {
    const s = await status(port, 25)
    log({ state: s.state, phase: s.phase, done: `${s.runsDone}/${s.runsTotal}`, focus: s.waitingForFocus || undefined })
    if (s.state !== 'running') return s
  }
}

const USAGE = 'usage: node run-suite.mjs --suite look|fov|<dir> --out <run dir> [--levels first,third,drone] [--fps 60] [--repeats 2] [--spawn x,y,z,yaw] [--port 8123] [--input component|keyboard] [--dt real|fixed] [--only <ids>]'
let a
try {
  a = parseArgs(process.argv.slice(2), {
    suite: '', out: '', levels: 'first,third,drone', fps: '60', repeats: '2', spawn: TRACK.spawn, port: '8123',
    input: 'component', dt: 'real', only: '',
  })
  if (!a.suite || !a.out) throw new Error('--suite and --out are needed')
} catch (e) {
  console.error(`${e.message}\n${USAGE}`)
  process.exit(2)
}
const port = Number(a.port)
const scenarios = loadSuite(a.suite, a.only || null)
const levels = levelsOf(a.levels)
const fpsList = a.fps.split(',').map(Number)
const out = path.resolve(a.out)

let before
try {
  before = await status(port)
} catch (e) {
  console.error(`no MCP server on 127.0.0.1:${port}: ${e.message}`)
  process.exit(2)
}
if (before.state === 'running') {
  console.error(`a suite is already running (${before.runsDone}/${before.runsTotal}); not touching it`)
  process.exit(2)
}

let failed = false
for (const level of levels) {
  log({ level, mode: await mcp(port, 'set_camera_mode', { mode: LEVELS[level].unity }) })
  await sleep(2000)
  for (const fps of fpsList) {
    // the recorder takes the frame rate from each scenario: a copy of the suite at this rate
    const suite = writeSuiteAt(scenarios, fps, path.join(out, '.suites', `fps${fps}`))
    const s = await runSuite(port, {
      suite, repeats: Number(a.repeats), spawn: a.spawn, input: a.input, dt: a.dt, animations: false,
      out: path.join(out, level),
    })
    for (const f of s.files ?? []) log({ wrote: f.path, frames: f.frames, dropped: f.dropped, mismatch: f.inputMismatchFrames })
    if (s.state !== 'completed' || (s.errors ?? []).length) {
      failed = true
      log({ level, fps, state: s.state, errors: s.errors })
    }
  }
}
process.exit(failed ? 1 : 0)
