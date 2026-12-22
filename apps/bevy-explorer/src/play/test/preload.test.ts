import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const adapter = vi.fn()

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('parent', {})
  vi.stubGlobal('crossOriginIsolated', true)
  vi.stubGlobal('navigator', { userAgent: 'Chrome/140', gpu: { requestAdapter: adapter } })
  adapter.mockReset().mockResolvedValue({ info: { vendor: 'apple' } })
  history.replaceState(null, '', '/play/app.html')
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.head.querySelectorAll('link[rel="preload"]').forEach((link) => link.remove())
  delete window.__bevyBootConfig
  history.replaceState(null, '', '/')
})

const links = () => document.head.querySelectorAll<HTMLLinkElement>('link[rel="preload"]')

describe('the early Play download', () => {
  it.each(['?mock=1', '?showcase=1', '?gate=1', '?gate=browser', '?gate=gpu'])('skips %s', async (query) => {
    history.replaceState(null, '', query)
    await (await import('../lib/preload')).preloadPlayEngine()
    expect(links()).toHaveLength(0)
    expect(adapter).not.toHaveBeenCalled()
  })

  it.each(['Android Chrome/140', 'Macintosh Safari/605', 'Firefox/140'])('respects the device gate for %s', async (userAgent) => {
    vi.stubGlobal('navigator', { userAgent, gpu: { requestAdapter: adapter } })
    await (await import('../lib/preload')).preloadPlayEngine()
    expect(links()).toHaveLength(0)
    expect(adapter).not.toHaveBeenCalled()
  })

  it('skips the top-level redirect, non-isolated shell and host-owned boot', async () => {
    const { preloadPlayEngine } = await import('../lib/preload')
    vi.stubGlobal('crossOriginIsolated', false)
    await preloadPlayEngine()
    vi.stubGlobal('crossOriginIsolated', true)
    vi.stubGlobal('parent', window)
    await preloadPlayEngine()
    vi.stubGlobal('parent', {})
    window.__bevyBootConfig = {} as Window['__bevyBootConfig']
    await preloadPlayEngine()
    expect(links()).toHaveLength(0)
    expect(adapter).not.toHaveBeenCalled()
  })

  it('waits for the adapter and skips a blocked GPU', async () => {
    let answer!: (value: null) => void
    adapter.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const pending = (await import('../lib/preload')).preloadPlayEngine()
    expect(links()).toHaveLength(0)
    answer(null)
    await pending
    expect(links()).toHaveLength(0)
  })

  it('shares one GPU result and one fixed fetch with the HUD even on a repeated mount', async () => {
    history.replaceState(null, '', '?realm=https://example.org')
    const { preloadPlayEngine } = await import('../lib/preload')
    const { bootGpu, preloadEngineBytes } = await import('@explorer-core/lib/enginePreload')
    await Promise.all([preloadPlayEngine(), preloadPlayEngine()])
    expect((await bootGpu(new URLSearchParams())).adapter?.vendor).toBe('apple')
    preloadEngineBytes(location.origin + '/play/engine')
    expect(adapter).toHaveBeenCalledTimes(1)
    expect(links()).toHaveLength(1)
    expect(links()[0].href).toBe(location.origin + '/play/engine/pkg/webgpu_build_bg.wasm')
    expect(links()[0].crossOrigin).toBe('anonymous')
    expect(links()[0].getAttribute('as')).toBe('fetch')
    expect(window.__bevyBootConfig).toBeUndefined()
  })
})
