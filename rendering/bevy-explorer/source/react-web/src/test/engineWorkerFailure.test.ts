// DOMAIN: the engine's workers when one does not start, or the async one ends (deploy/web/engine/engine.js).
// Bevy's worker script catches the error and posts `{ __bevy_ready, error }`, and nothing throws on the
// page: engine.js hands it to boot.js, which tells the host at once, and the async one's to the engine,
// which stops. An async worker whose script does not load posts nothing, and play goes on. Over a
// stand-in for the wasm-bindgen glue, whose render worker is the one engine_prepare_render returns.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const glue = vi.hoisted(() => ({
  render: null as unknown as EventTarget,
  engine: null as unknown as EventTarget,
  asyncCompute: null as unknown as EventTarget,
  reportLost: null as unknown as (reason: string) => void
}))
vi.mock('./pkg/webgpu_build.js', () => ({
  default: vi.fn(),
  engine_prepare_render: () => glue.render,
  engine_start: () => ({ engine: glue.engine, render: glue.render, compute: [], asyncCompute: [glue.asyncCompute] }),
  report_async_worker_lost: (reason: string) => glue.reportLost(reason),
  ...Object.fromEntries(
    ['engine_init', 'engine_spawn_worker', 'engine_console_command', 'engine_home_scene', 'engine_terms_accepted', 'engine_crash_event', 'engine_refused_allocation', 'engine_refused_allocation_at',
      'engine_set_pulse_certificate_hash', 'engine_set_perf_stream', 'engine_perf_take', 'engine_set_scene_loop_mode', 'gpu_cache_hash',
      'report_pointer_lock', 'media_host_main', 'audio_host_main', 'livekit_host_main', 'engine_set_viewport_fps_cap', 'engine_set_page_focus',
      'engine_set_hud_main_thread_cost'].map((name) => [name, vi.fn()])
  )
}))
// the scene sandbox binds browser internals as it is evaluated, and nothing here starts a scene
vi.mock('../../../deploy/web/engine/sandbox_host.js', () => ({ createSandboxHost: vi.fn() }))

type OnFailed = (e: Error) => void
type EngineModule = { prepareRender: (onFailed: OnFailed) => Promise<void>; start: (options: object, onFailed: OnFailed) => void }
type PageWindow = Window & { __gpuCacheReady?: () => void; __bevyStarted?: boolean; reportEngineError?: (err: unknown, source?: string) => void; engine_console_command?: unknown; hideHeader?: () => void; showCanvas?: () => void }
const page = window as PageWindow

async function engineModule(): Promise<EngineModule> {
  vi.resetModules()
  // @ts-expect-error TS7016: plain JS served as is by the engine page, so it has no declarations
  return (await import('../../../deploy/web/engine/engine.js')) as EngineModule
}
const post = (worker: EventTarget, data: object): boolean => worker.dispatchEvent(new MessageEvent('message', { data }))

beforeEach(() => {
  glue.render = new EventTarget()
  glue.engine = new EventTarget()
  glue.asyncCompute = new EventTarget()
  glue.reportLost = vi.fn()
  delete page.__bevyStarted
  delete page.engine_console_command
  // boot.js's part of the page
  page.hideHeader = () => undefined
  page.showCanvas = () => undefined
  document.body.innerHTML = '<canvas id="mygame-canvas"></canvas>'
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a worker of the engine that does not start', () => {
  it('is reported when the render worker is refused the GPU', async () => {
    const onFailed = vi.fn()
    void (await engineModule()).prepareRender(onFailed)
    post(glue.render, { __bevy_ready: 'render', error: 'TypeError: requestDevice of null' })
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledWith(new Error('TypeError: requestDevice of null')))
  })

  it('is reported when the render worker fails after its GPU cache was warm', async () => {
    const onFailed = vi.fn()
    const prepared = (await engineModule()).prepareRender(onFailed)
    page.__gpuCacheReady?.()
    await prepared
    expect(onFailed).not.toHaveBeenCalled()
    post(glue.render, { __bevy_ready: 'render', error: 'no surface' })
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledWith(new Error('no surface')))
  })

  it('is reported when its script does not load', async () => {
    const onFailed = vi.fn()
    void (await engineModule()).prepareRender(onFailed)
    glue.render.dispatchEvent(new Event('error'))
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledWith(new Error("The script of one of the engine's workers could not be loaded.")))
  })

  it('is not reported for an exception that a running worker did not catch', async () => {
    const onFailed = vi.fn()
    const prepared = (await engineModule()).prepareRender(onFailed)
    glue.render.dispatchEvent(new ErrorEvent('error', { message: 'Uncaught TypeError' }))
    page.__gpuCacheReady?.()
    await prepared
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('is no failure when an older glue returns no render worker', async () => {
    glue.render = undefined as unknown as EventTarget
    const onFailed = vi.fn()
    const prepared = (await engineModule()).prepareRender(onFailed)
    page.__gpuCacheReady?.()
    await prepared
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('is reported when the engine worker fails to run the engine', async () => {
    const onFailed = vi.fn()
    ;(await engineModule()).start({}, onFailed)
    post(glue.engine, { __bevy_ready: 'engine', error: 'unknown option' })
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledWith(new Error('unknown option')))
    expect(page.engine_console_command).toBeUndefined()
  })

  it('is not reported for one that started', async () => {
    const onFailed = vi.fn()
    ;(await engineModule()).start({}, onFailed)
    post(glue.engine, { __bevy_ready: 'engine' })
    await vi.waitFor(() => expect(page.engine_console_command).toBeDefined())
    expect(onFailed).not.toHaveBeenCalled()
  })
})

describe('when the engine has started', () => {
  let reportLost: Mock<(reason: string) => void>
  let recordError: Mock<(err: unknown, source?: string) => void>
  let log: Mock<(...args: unknown[]) => void>

  beforeEach(async () => {
    reportLost = vi.fn()
    recordError = vi.fn()
    log = vi.fn()
    page.reportEngineError = recordError
    glue.reportLost = reportLost
    vi.spyOn(console, 'log').mockImplementation(log)
    ;(await engineModule()).start({}, vi.fn())
  })

  afterEach(() => {
    delete page.reportEngineError
  })

  describe('and the async worker traps without a panic', () => {
    beforeEach(() => {
      post(glue.asyncCompute, { __bevy_ready: 'async', error: 'RuntimeError: unreachable' })
    })

    it("should give the engine the worker's error", async () => {
      await vi.waitFor(() => expect(reportLost).toHaveBeenCalledExactlyOnceWith('RuntimeError: unreachable'))
    })

    it('should record that error for the crash watchdog', async () => {
      await vi.waitFor(() => expect(recordError).toHaveBeenCalledExactlyOnceWith('RuntimeError: unreachable', 'async 0 worker'))
    })

    it('should log that the worker failed', () => {
      expect(log).toHaveBeenCalledWith('[Main JS] async 0 worker failed')
    })
  })

  describe('and the async worker panics', () => {
    beforeEach(() => {
      post(glue.asyncCompute, { __bevy_log: 'error', args: ['panicked at trimesh.rs:1:1:\nseeded panic'] })
      post(glue.asyncCompute, { __bevy_ready: 'async', error: 'RuntimeError: unreachable' })
    })

    it('should give the engine the panic', async () => {
      await vi.waitFor(() => expect(reportLost).toHaveBeenCalledExactlyOnceWith('panicked at trimesh.rs:1:1:\nseeded panic'))
    })
  })

  describe('and the async worker traps just after another worker panicked', () => {
    beforeEach(() => {
      post(glue.render, { __bevy_log: 'error', args: ['panicked at mesh.rs:559:9:\nindex out of bounds'] })
      post(glue.asyncCompute, { __bevy_ready: 'async', error: 'RuntimeError: unreachable' })
    })

    it("should give the engine the worker's own error", async () => {
      await vi.waitFor(() => expect(reportLost).toHaveBeenCalledExactlyOnceWith('RuntimeError: unreachable'))
    })
  })

  describe("and the async worker's script does not load", () => {
    beforeEach(async () => {
      glue.asyncCompute.dispatchEvent(new Event('error'))
      await new Promise((resolve) => setTimeout(resolve))
    })

    it('should not report it lost', () => {
      expect(reportLost).not.toHaveBeenCalled()
    })
  })

  describe('and the async worker sends another message', () => {
    beforeEach(async () => {
      post(glue.asyncCompute, { __bevy_log: 'info', args: ['x'] })
      await new Promise((resolve) => setTimeout(resolve))
    })

    it('should not report it lost', () => {
      expect(reportLost).not.toHaveBeenCalled()
    })
  })
})
