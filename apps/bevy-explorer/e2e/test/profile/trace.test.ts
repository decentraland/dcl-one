// What is read from a trace's lines, as Chrome writes them.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { parseTrace, readTrace, type Trace, whatAt } from '../../profile/trace.ts'

/** The events as Chrome writes them: one on each line, the last one with the end of the file. */
function lines(events: object[]): string[] {
  return ['{"traceEvents":[', ...events.map((event, index) => JSON.stringify(event) + (index < events.length - 1 ? ',' : '],"metadata":{"product":"Chrome"}}'))]
}

const event = (name: string, ts: number, more: object = {}): object => ({ args: {}, cat: 'devtools.timeline', name, ph: 'X', pid: 1, tid: 2, ts, ...more })
const chunk = (samples: number[], timeDeltas: number[], nodes: object[] = []): object => event('ProfileChunk', 0, { ph: 'P', id: '0x1', tid: 9, args: { data: { cpuProfile: { nodes, samples }, timeDeltas } } })

describe('when a trace is read', () => {
  let trace: Trace

  beforeEach(async () => {
    trace = await parseTrace(
      lines([
        event('thread_name', 0, { ph: 'M', args: { name: 'Worker' } }),
        event('thread_name', 0, { ph: 'M', tid: 3, args: { name: 'CrGpuMain' } }),
        event('Profile', 90, { ph: 'P', id: '0x1', args: { data: { startTime: 100 } } }),
        chunk([1, 2], [10, 20], [{ id: 1, callFrame: { functionName: '(root)' } }, { id: 2, parent: 1, callFrame: { functionName: 'run', url: 'a.js' } }]),
        chunk([1, 2], [30, -5]),
        event('clock_sync', 500, { ph: 'c', args: { sync_id: 'here' } }),
        event('FireAnimationFrame', 700),
        event('FireAnimationFrame', 600),
        event('wasm.Outer', 200, { dur: 100, cat: 'v8.wasm' }),
        event('wasm.Inner', 220, { dur: 10, cat: 'v8.wasm' }),
        event('Flush', 290, { dur: 5, cat: 'gpu', tid: 4 }),
        event('Submit', 300, { dur: 50, cat: 'gpu', tid: 3 }),
        event('RunTask', 300, { dur: 50 }),
        event('clock_sync', 900, { ph: 'c', args: { sync_id: 'the last event' } })
      ])
    )
  })

  it('should find the marks, the one at the very end too', () => {
    assert.deepEqual([...trace.marks], [['here', 500], ['the last event', 900]])
  })

  it('should put the frames of a thread in the order of time', () => {
    assert.deepEqual([...trace.frames], [['1:2', [600, 700]]])
  })

  it('should date the samples of a thread, in the order of time, over all its parts', () => {
    const [{ id, name, at, node }] = trace.threads as [Trace['threads'][number]]
    assert.deepEqual({ id, name, at, node }, { id: '1:2', name: 'Worker', at: [110, 130, 155, 160], node: [1, 2, 2, 1] })
  })

  it('should keep what called each function', () => {
    assert.deepEqual(trace.threads[0]!.nodes.get(2), { name: 'run', url: 'a.js', parent: 1 })
  })

  it("should name the engine's functions by their numbers, and those of no other file", async () => {
    const functions = ['http://localhost/engine/pkg/webgpu_build_bg.wasm', 'http://localhost/engine/pkg-scene/dcl_scene_wasm_bg.wasm'].flatMap((url, file) =>
      ['wasm-function[1]', 'wasm-function[7]', 'run'].map((functionName, index) => ({ id: file * 3 + index, callFrame: { functionName, url } }))
    )
    const { threads } = await parseTrace(lines([event('Profile', 90, { ph: 'P', id: '0x1' }), chunk([1], [1], functions)]), ['a', 'b::run'])
    assert.deepEqual([...threads[0]!.nodes.values()].map(({ name }) => name), ['b::run', 'wasm-function[7]', 'run', 'wasm-function[1]', 'wasm-function[7]', 'run'])
  })

  it('should tell the innermost event at a moment, on the thread it was on', () => {
    assert.deepEqual([199, 200, 225, 230, 299, 300].map((at) => whatAt(trace.threads[0]!.compiling, at)), [undefined, 'wasm.Outer', 'wasm.Inner', 'wasm.Outer', 'wasm.Outer', undefined])
    // the flush was on another thread
    assert.deepEqual([292, 299, 320, 350].map((at) => whatAt(trace.gpu, at)), [undefined, undefined, 'Submit', undefined])
  })
})

describe('when a trace file is read', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'trace-'))
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('should unpack it', async () => {
    const file = path.join(dir, 'trace.json.gz')
    await writeFile(file, gzipSync(lines([event('clock_sync', 5, { args: { sync_id: 'a' } })]).join('\n')))
    assert.deepEqual([...(await readTrace(file)).marks], [['a', 5]])
  })

  it('should fail for a file that was cut short', async () => {
    const file = path.join(dir, 'trace.json.gz')
    await writeFile(file, gzipSync(lines([event('clock_sync', 5)]).join('\n')).subarray(0, 40))
    await assert.rejects(readTrace(file), /unexpected end of file/)
  })
})
