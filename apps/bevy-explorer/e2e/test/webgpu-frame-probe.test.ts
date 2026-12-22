import assert from 'node:assert/strict'
import { test } from 'node:test'
import { frameProbe, instrumentWorker } from '../scripts/webgpu-frame-probe.ts'

function browser() {
  let time = 0
  let id = 0
  const callbacks = new Map<number, (stamp: number) => void>()
  const reports: string[] = []
  const frames: number[] = []
  const schedule = frameProbe(
    callback => { callbacks.set(++id, callback); return id },
    handle => callbacks.delete(handle),
    () => time,
    line => reports.push(line)
  )
  function tick(stamp: number) {
    time = stamp
    for (const [handle, callback] of [...callbacks]) {
      callbacks.delete(handle)
      callback(stamp)
    }
  }
  return { request: () => schedule(stamp => frames.push(stamp)), tick, callbacks, reports, frames }
}

test('a late scene consumes the newest tick once and never builds a backlog', () => {
  const b = browser()
  b.request()
  b.tick(0)
  assert.equal(b.callbacks.size, 0)
  b.request()
  b.tick(15_000)
  assert.match(b.reports[0]!, /"mode":"normal"/)
  for (const stamp of [15_016, 15_032, 15_048]) b.tick(stamp)
  assert.equal(b.callbacks.size, 1)
  assert.deepEqual(b.frames, [0, 15_000])
  b.request()
  b.request()
  assert.deepEqual(b.frames, [0, 15_000, 15_048])
  assert.throws(b.request, /single render frame consumer/)
  b.tick(15_064)
  assert.deepEqual(b.frames, [0, 15_000, 15_048, 15_064])
})

test('a waiting scene receives the tick and returning to normal cancels the next one', () => {
  const b = browser()
  for (const stamp of [0, 15_000, 15_016, 30_016]) {
    b.request()
    b.tick(stamp)
  }
  assert.match(b.reports[1]!, /"mode":"early"/)
  assert.equal(b.callbacks.size, 0)
  b.tick(30_032)
  b.request()
  assert.deepEqual(b.frames, [0, 15_000, 15_016, 30_016])
  b.tick(30_048)
  assert.equal(b.frames.at(-1), 30_048)
})

test('refuse an incompatible build instead of silently benchmarking the control twice', () => {
  const entry = 'export function __bevy_render_worker_main(canvas) {}'
  assert.throws(() => instrumentWorker(''), /one render worker entry/)
  assert.throws(() => instrumentWorker(entry + entry), /one render worker entry/)
  assert.match(instrumentWorker(entry), /\[frame-probe\]/)
})
