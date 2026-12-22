import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error TS7016 The engine serves plain JS.
import { installRenderFrames } from '../../../deploy/web/engine/render_frames.js'

function renderWorker() {
  vi.useFakeTimers()
  const frames = new Map<number, FrameRequestCallback>()
  let next = 0
  const worker = Object.assign(new EventTarget(), {
    performance, setTimeout, clearTimeout,
    requestAnimationFrame(draw: FrameRequestCallback) {
      frames.set(++next, draw)
      return next
    },
    cancelAnimationFrame(id: number) { frames.delete(id) }
  })
  installRenderFrames(10, worker)
  const background = (backgroundFrames: boolean) =>
    worker.dispatchEvent(new MessageEvent('message', { data: { backgroundFrames } }))
  return { worker, frames, background }
}

afterEach(() => vi.useRealTimers())

it('advances pending frames at 10 FPS only during background work', () => {
  const { worker, frames, background } = renderWorker()
  const draw = vi.fn()
  const id = worker.requestAnimationFrame(draw)
  const lateFrame = frames.get(id)!
  vi.advanceTimersByTime(1000)
  expect(draw).not.toHaveBeenCalled()
  background(true)
  vi.advanceTimersByTime(99)
  expect(draw).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(draw).toHaveBeenCalledOnce()
  expect(frames.size).toBe(0)
  lateFrame(345)
  expect(draw).toHaveBeenCalledOnce()
  worker.requestAnimationFrame(draw)
  vi.advanceTimersByTime(100)
  expect(draw).toHaveBeenCalledTimes(2)
  const pending = worker.requestAnimationFrame(draw)
  background(false)
  expect(vi.getTimerCount()).toBe(0)
  frames.get(pending)!(456)
  expect(draw).toHaveBeenLastCalledWith(456)
})

it('lets a native frame or cancellation win without leaving a timer behind', () => {
  const { worker, frames, background } = renderWorker()
  background(true)
  const draw = vi.fn()
  const id = worker.requestAnimationFrame(draw)
  frames.get(id)!(123)
  expect(draw).toHaveBeenCalledWith(123)
  expect(vi.getTimerCount()).toBe(0)
  worker.cancelAnimationFrame(worker.requestAnimationFrame(draw))
  vi.advanceTimersByTime(1000)
  expect(draw).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
