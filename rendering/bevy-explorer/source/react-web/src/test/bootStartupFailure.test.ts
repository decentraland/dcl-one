// DOMAIN: the engine page's boot (deploy/web/engine/boot.js) when it fails before the engine runs:
// the engine module's initialisation rejects (a wasm that does not download or compile, engine_init
// throwing) or the render worker's GPU set-up is refused. boot.js tells the host through
// window.__bevyBootFailure, which the HUD turns into its crash screen; before, it only logged the
// error and the loading bar stayed up for ever. And the engine's first frame, the host's sign of life
// after a launch (window.__engineFirstFrame). boot.js is imported as the page does, over a stand-in
// for the engine module.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// boot.js reads window.__serviceUrl as it is evaluated: the host defines it there
import '../lib/baseDomain'

const engine = vi.hoisted(() => ({
  init: (): Promise<void> => Promise.resolve(),
  prepareRender: (): Promise<void> => new Promise(() => undefined)
}))

vi.mock('../../../deploy/web/engine/engine.js', () => ({
  initEngine: () => engine.init(),
  prepareRender: () => engine.prepareRender(),
  start: vi.fn(),
  applyOptionsToUrlParams: vi.fn(),
  engine_home_scene: vi.fn(),
  engine_terms_accepted: vi.fn(),
  engine_crash_event: vi.fn(() => null),
  engine_set_pulse_certificate_hash: vi.fn(),
  engine_set_perf_stream: vi.fn(),
  engine_perf_take: vi.fn(),
  engine_set_scene_loop_mode: vi.fn()
}))

type PageWindow = Window & {
  __bevyBootFailure?: { message: string }
  __bevyReadyToLaunch?: boolean
  __engineHeartbeat?: () => void
  __engineFirstFrame?: boolean
  __bevyLoadProgress?: number
  __bevyLoadReports?: number
  setLoadingStepProgress?: (step: string, pct: number) => void
}
const page = window as PageWindow
const realError = console.error

async function boot(): Promise<void> {
  vi.resetModules()
  // @ts-expect-error TS7016: plain JS served as is by the engine page, so it has no declarations
  await import('../../../deploy/web/engine/boot.js')
}

beforeEach(() => {
  console.error = vi.fn()
  delete page.__bevyBootFailure
  delete page.__bevyReadyToLaunch
  delete page.__engineFirstFrame
})

afterEach(() => {
  console.error = realError
})

describe('a boot that fails before the engine runs', () => {
  it('tells the host when the engine module does not initialise', async () => {
    engine.init = () => Promise.reject(new Error('WASM fetch failed: 404 Not Found'))
    await boot()
    await vi.waitFor(() => expect(page.__bevyBootFailure).toBeDefined())
    expect(page.__bevyBootFailure?.message).toContain('WASM fetch failed: 404 Not Found')
    expect(page.__bevyReadyToLaunch).toBeUndefined()
  })

  it('tells the host when the GPU set-up is refused', async () => {
    engine.init = () => Promise.resolve()
    engine.prepareRender = () => Promise.reject(new Error('Unable to find a GPU!'))
    await boot()
    await vi.waitFor(() => expect(page.__bevyBootFailure).toBeDefined())
    expect(page.__bevyBootFailure?.message).toContain('Unable to find a GPU!')
  })

  it('counts each report of the loader, also one that does not move the progress', async () => {
    engine.init = () => new Promise(() => undefined)
    await boot()
    const progress = page.__bevyLoadProgress
    const reports = page.__bevyLoadReports ?? 0
    // a chunk of a wasm whose size is unknown, or one too small to move the rounded percentage
    page.setLoadingStepProgress?.('download', 0)
    page.setLoadingStepProgress?.('download', 0)
    expect(page.__bevyLoadProgress).toBe(progress)
    expect(page.__bevyLoadReports).toBe(reports + 2)
  })

  it('reports nothing for a boot that is still going, and marks the first frame', async () => {
    engine.init = () => Promise.resolve()
    engine.prepareRender = () => new Promise(() => undefined)
    await boot()
    await Promise.resolve()
    expect(page.__bevyBootFailure).toBeUndefined()
    expect(page.__engineFirstFrame).toBeUndefined()
    page.__engineHeartbeat?.()
    expect(page.__engineFirstFrame).toBe(true)
  })
})
