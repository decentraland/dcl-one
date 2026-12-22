// DOMAIN: the engine's async worker when it dies (deploy/web/engine/engine.js). Its entry never
// returns, so the error bevy's worker script posts for it can only be the trap that ended it;
// engine.js hands it to the crash watchdog (boot.js). Over a stand-in for the wasm-bindgen glue.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
// @ts-expect-error TS7016: plain JS served as is by the engine page, so it has no declarations
import { start } from '../../../deploy/web/engine/engine.js'

type PageWindow = Window & {
  __bevyStarted?: boolean
  __engineWorkerLost?: (err: Error) => void
  hideHeader?: () => void
  showCanvas?: () => void
}

const glue = vi.hoisted(() => ({ workers: {} as { engine: EventTarget; render: EventTarget; compute: EventTarget[]; asyncCompute: EventTarget[] } }))

// as engine.js names it: the file is made by the wasm build
vi.mock('./pkg/webgpu_build.js', () => ({
  default: vi.fn(),
  engine_start: () => glue.workers,
  ...Object.fromEntries(
    [
      'engine_init', 'engine_spawn_worker', 'engine_console_command', 'engine_home_scene', 'engine_terms_accepted', 'engine_crash_event',
      'engine_set_pulse_certificate_hash', 'engine_set_perf_stream', 'engine_perf_take', 'engine_set_scene_loop_mode', 'gpu_cache_hash',
      'report_pointer_lock', 'media_host_main', 'audio_host_main', 'livekit_host_main', 'engine_prepare_render', 'engine_set_viewport_active',
      'engine_set_page_focus', 'engine_set_hud_main_thread_cost'
    ].map((name) => [name, vi.fn()])
  )
}))
// the scene sandbox binds browser internals as it is evaluated, and nothing here starts a scene
vi.mock('../../../deploy/web/engine/sandbox_host.js', () => ({ createSandboxHost: vi.fn() }))

const page = window as PageWindow

describe('when the engine has started', () => {
  let worker: EventTarget
  let lost: Mock<(err: Error) => void>
  let log: Mock<(...args: unknown[]) => void>

  beforeEach(() => {
    worker = new EventTarget()
    lost = vi.fn()
    log = vi.fn()
    glue.workers = { engine: new EventTarget(), render: new EventTarget(), compute: [], asyncCompute: [worker] }
    page.__engineWorkerLost = lost
    page.hideHeader = () => undefined
    page.showCanvas = () => undefined
    document.body.innerHTML = '<canvas id="mygame-canvas"></canvas>'
    vi.spyOn(console, 'log').mockImplementation(log)
    start({})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete page.__engineWorkerLost
    delete page.__bevyStarted
    delete page.hideHeader
    delete page.showCanvas
    document.body.innerHTML = ''
  })

  describe('and the async worker traps', () => {
    beforeEach(() => {
      worker.dispatchEvent(new MessageEvent('message', { data: { __bevy_ready: 'async', error: 'RuntimeError: unreachable' } }))
    })

    it('should hand the error to the crash watchdog', async () => {
      await vi.waitFor(() => expect(lost).toHaveBeenCalledExactlyOnceWith(new Error('RuntimeError: unreachable')))
    })

    it('should not log the worker as ready', () => {
      expect(log).toHaveBeenCalledWith('[Main JS] async 0 worker failed')
    })
  })

  describe('and the async worker sends another message', () => {
    beforeEach(async () => {
      worker.dispatchEvent(new MessageEvent('message', { data: { __bevy_log: 'info', args: ['x'] } }))
      await Promise.resolve()
    })

    it('should not report it lost', () => {
      expect(lost).not.toHaveBeenCalled()
    })
  })
})
