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
  installRenderFrames(worker)
  const background = (backgroundFrames: boolean) =>
    worker.dispatchEvent(new MessageEvent('message', { data: { backgroundFrames } }))
  return { worker, frames, background }
}

afterEach(() => vi.useRealTimers())

it('keeps hidden play paused by default and applies changes without another tab switch', () => {
  const document = Object.assign(new EventTarget(), { hidden: true })
  const page = { document, __bevySetRunInBackground: vi.fn<(on: boolean) => void>() }
  const setFpsCap = vi.fn()
  const postMessage = vi.fn()
  installViewport(page, { postMessage }, setFpsCap, vi.fn())
  expect(setFpsCap).toHaveBeenLastCalledWith(5)
  expect(postMessage).not.toHaveBeenCalled()
  page.__bevySetRunInBackground(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setFpsCap).toHaveBeenLastCalledWith(10)
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ backgroundFrames: true })
  page.__bevySetRunInBackground(false)
  expect(postMessage).toHaveBeenLastCalledWith({ backgroundFrames: false })
  expect(setFpsCap).toHaveBeenLastCalledWith(5)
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

it.each([false, true])('applies the first override while asleep and restores the saved setting (%s)', async (saved) => {
  const { worker, background } = renderWorker()
  const document = Object.assign(new EventTarget(), { hidden: false })
  const page = {
    document,
    __bevySetRunInBackground: vi.fn<(on: boolean) => void>(),
    __bevySetViewportActive: vi.fn<(active: boolean) => void>()
  }
  const setFpsCap = vi.fn()
  const postMessage = vi.fn(({ backgroundFrames }: { backgroundFrames: boolean }) => background(backgroundFrames))
  const setting = '/session_graphics run_in_background'
  const command = vi.fn((line: string) => new Promise<string>((resolve) => {
    worker.requestAnimationFrame(() => {
      page.__bevySetRunInBackground(line === setting ? saved : line.endsWith(' true'))
      resolve('applied')
    })
  }))
  const run = installViewport(page, { postMessage }, setFpsCap, command)
  page.__bevySetViewportActive(false)
  expect(setFpsCap).toHaveBeenLastCalledWith(5)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  page.__bevySetViewportActive(true)
  vi.advanceTimersByTime(1000)
  expect(postMessage).not.toHaveBeenCalled()

  const enable = run(setting + ' true')
  expect(setFpsCap).toHaveBeenLastCalledWith(10)
  vi.advanceTimersByTime(100)
  await expect(enable).resolves.toBe('applied')
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ backgroundFrames: true })
  const disable = run(setting + ' false')
  vi.advanceTimersByTime(100)
  await disable
  expect(setFpsCap).toHaveBeenLastCalledWith(5)
  const restore = run(setting)
  vi.advanceTimersByTime(100)
  await restore
  expect(setFpsCap).toHaveBeenLastCalledWith(saved ? 10 : 5)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  expect(setFpsCap).toHaveBeenLastCalledWith(undefined)
  expect(vi.getTimerCount()).toBe(0)
})

it('continues rendering when Bevy publishes the new value after the command reply', async () => {
  const { worker, background } = renderWorker()
  const document = Object.assign(new EventTarget(), { hidden: true })
  const page = { document, __bevySetRunInBackground: vi.fn<(on: boolean) => void>() }
  const postMessage = ({ backgroundFrames }: { backgroundFrames: boolean }) => background(backgroundFrames)
  const run = installViewport(page, { postMessage }, vi.fn(), async () => 'ok')
  const draw = vi.fn()
  worker.requestAnimationFrame(draw)
  await run('/session_graphics run_in_background true')
  page.__bevySetRunInBackground(true)
  vi.advanceTimersByTime(100)
  expect(draw).toHaveBeenCalledOnce()
})

it('keeps the worker awake until overlapping overrides settle, including errors', async () => {
  const document = Object.assign(new EventTarget(), { hidden: true })
  const postMessage = vi.fn()
  let finish!: () => void
  const command = vi.fn().mockResolvedValueOnce('ok')
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    .mockRejectedValueOnce(new Error('refused'))
  const run = installViewport({ document }, { postMessage }, vi.fn(), command)
  await run('/session_graphics fps 60')
  expect(postMessage).not.toHaveBeenCalled()
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  const first = run('/session_graphics run_in_background true')
  expect(postMessage).not.toHaveBeenCalled()
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  await expect(run('/session_graphics run_in_background false')).rejects.toThrow('refused')
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ backgroundFrames: true })
  finish()
  await first
  expect(postMessage).toHaveBeenLastCalledWith({ backgroundFrames: false })
})
