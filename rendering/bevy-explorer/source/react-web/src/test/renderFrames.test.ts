import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error TS7016 The engine serves plain JS.
import { installRenderFrames, installViewport } from '../../../deploy/web/engine/render_frames.js'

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

it('keeps hidden play paused by default and applies changes without another tab switch', () => {
  const document = Object.assign(new EventTarget(), { hidden: true })
  const page = { document, __bevySetRunInBackground: vi.fn<(on: boolean) => void>() }
  const setActive = vi.fn()
  const postMessage = vi.fn()
  installViewport(page, { postMessage }, setActive)
  expect(setActive).toHaveBeenLastCalledWith(false, false)
  expect(postMessage).not.toHaveBeenCalled()
  page.__bevySetRunInBackground(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setActive).toHaveBeenLastCalledWith(false, true)
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ backgroundFrames: true })
  page.__bevySetRunInBackground(false)
  expect(postMessage).toHaveBeenLastCalledWith({ backgroundFrames: false })
  expect(setActive).toHaveBeenLastCalledWith(false, false)
})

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

it('lets a native frame win without leaving a timer behind', () => {
  const { worker, frames, background } = renderWorker()
  background(true)
  const draw = vi.fn()
  const id = worker.requestAnimationFrame(draw)
  frames.get(id)!(123)
  expect(draw).toHaveBeenCalledWith(123)
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(1000)
  expect(draw).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([false, true])('wakes an already hidden editor for a tool and restores the player setting (%s)', (enabled) => {
  const { worker, frames, background } = renderWorker()
  const document = Object.assign(new EventTarget(), { hidden: false })
  const page = {
    document,
    __bevySetRunInBackground: vi.fn<(on: boolean) => void>(),
    __bevySetViewportActive: vi.fn<(active: boolean, tool?: boolean) => void>()
  }
  const setActive = vi.fn()
  const postMessage = vi.fn(({ backgroundFrames }: { backgroundFrames: boolean }) => background(backgroundFrames))
  installViewport(page, { postMessage }, setActive)
  expect(setActive).toHaveBeenLastCalledWith(true, false)
  page.__bevySetRunInBackground(enabled)
  page.__bevySetViewportActive(false, false)
  expect(setActive).toHaveBeenLastCalledWith(false, false)
  expect(postMessage).not.toHaveBeenCalled()

  const draw = vi.fn()
  worker.requestAnimationFrame(draw)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(1000)
  expect(draw).not.toHaveBeenCalled()
  page.__bevySetViewportActive(true, true)
  expect(setActive).toHaveBeenLastCalledWith(false, true)
  vi.advanceTimersByTime(50)
  page.__bevySetViewportActive(true, true)
  vi.advanceTimersByTime(50)
  expect(draw).toHaveBeenCalledOnce()
  expect(postMessage).toHaveBeenCalledTimes(1)

  const id = worker.requestAnimationFrame(draw)
  page.__bevySetViewportActive(true, false)
  vi.advanceTimersByTime(1000)
  expect(draw).toHaveBeenCalledOnce()
  page.__bevySetViewportActive(true)
  expect(setActive).toHaveBeenLastCalledWith(false, enabled)
  vi.advanceTimersByTime(100)
  expect(draw).toHaveBeenCalledTimes(enabled ? 2 : 1)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setActive).toHaveBeenLastCalledWith(true, false)
  frames.get(id)?.(3000)
  expect(draw).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})
