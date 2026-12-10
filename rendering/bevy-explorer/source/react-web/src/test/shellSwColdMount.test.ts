// Cold first-visit shell mount (standalone react-web): when !crossOriginIsolated, app.html mounts
// immediately without waiting for SW activation or reloading, while registering service_worker.js
// in the background. When crossOriginIsolated is true, it waits for SW activation, reloads once,
// and refuses to mount if still isolated.
import { afterEach, describe, expect, it, vi } from 'vitest'

const page = vi.hoisted(() => ({ reloadPage: vi.fn(), openPage: vi.fn() }))
vi.mock('@explorer-core/lib/reloadPage', () => page)
vi.mock('@explorer-core/lib/prefs', async (original) => ({ ...(await original<object>()), migratePrefs: async () => {} }))
vi.mock('../shell/login', () => ({ request: vi.fn() }))

afterEach(() => {
  document.body.innerHTML = ''
  sessionStorage.clear()
  page.reloadPage.mockReset()
  vi.restoreAllMocks()
  vi.resetModules()
})

function stubServiceWorker(reg: Partial<ServiceWorkerRegistration>, controller: ServiceWorker | null = null) {
  const register = vi.fn().mockResolvedValue({
    update: vi.fn().mockResolvedValue(undefined),
    installing: null,
    waiting: null,
    active: null,
    ...reg
  })
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { controller, register },
    configurable: true
  })
  return register
}

describe('shell service worker cold-visit mount (react-web)', () => {
  it('mounts app.html immediately on cold visit when server sends Document-Isolation-Policy without reloading, and registers SW in background', async () => {
    history.replaceState(null, '', '/')
    Object.defineProperty(globalThis, 'crossOriginIsolated', { value: false, configurable: true })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(null, { status: 200, headers: { 'Document-Isolation-Policy': 'isolate-and-credentialless' } })
      )
    const pending = Object.assign(new EventTarget(), { state: 'installing' }) as unknown as ServiceWorker
    const register = stubServiceWorker({ installing: pending }, null)

    await import('../shell/main')

    await vi.waitFor(() => expect(document.querySelector('iframe')).not.toBeNull())
    expect(fetchSpy).toHaveBeenCalledWith(
      'app.html',
      expect.objectContaining({ method: 'HEAD', cache: 'no-store', signal: expect.any(AbortSignal) })
    )
    expect(register).toHaveBeenCalledWith('service_worker.js')
    expect(page.reloadPage).not.toHaveBeenCalled()
  })

  it('does not mount unisolated app.html on static hosts lacking Document-Isolation-Policy and reloads once SW activates', async () => {
    history.replaceState(null, '', '/')
    Object.defineProperty(globalThis, 'crossOriginIsolated', { value: false, configurable: true })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))
    const pending = Object.assign(new EventTarget(), { state: 'installing' }) as unknown as ServiceWorker
    const addListener = vi.spyOn(pending, 'addEventListener')
    stubServiceWorker({ installing: pending }, null)

    await import('../shell/main')

    await vi.waitFor(() => expect(addListener).toHaveBeenCalledWith('statechange', expect.any(Function)))
    expect(document.querySelector('iframe')).toBeNull()
    expect(page.reloadPage).not.toHaveBeenCalled()

    ;(pending as unknown as { state: string }).state = 'activated'
    pending.dispatchEvent(new Event('statechange'))

    await vi.waitFor(() => expect(page.reloadPage).toHaveBeenCalledTimes(1))
    expect(document.querySelector('iframe')).toBeNull()
  })

  it('waits for SW activation and reloads once when shell is crossOriginIsolated (legacy host)', async () => {
    history.replaceState(null, '', '/')
    Object.defineProperty(globalThis, 'crossOriginIsolated', { value: true, configurable: true })
    const pending = Object.assign(new EventTarget(), { state: 'installing' }) as unknown as ServiceWorker
    const addListener = vi.spyOn(pending, 'addEventListener')
    stubServiceWorker({ installing: pending }, null)

    await import('../shell/main')

    await vi.waitFor(() => expect(addListener).toHaveBeenCalledWith('statechange', expect.any(Function)))
    expect(document.querySelector('iframe')).toBeNull()
    expect(page.reloadPage).not.toHaveBeenCalled()

    ;(pending as unknown as { state: string }).state = 'activated'
    pending.dispatchEvent(new Event('statechange'))

    await vi.waitFor(() => expect(page.reloadPage).toHaveBeenCalledTimes(1))
    expect(document.querySelector('iframe')).toBeNull()
  })

  it('refuses to mount app.html if shell remains crossOriginIsolated after SW reload', async () => {
    history.replaceState(null, '', '/')
    Object.defineProperty(globalThis, 'crossOriginIsolated', { value: true, configurable: true })
    sessionStorage.setItem('coi_sw_reloaded', 'true')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    stubServiceWorker({ active: {} as ServiceWorker }, null)

    await import('../shell/main')

    await vi.waitFor(() => expect(document.querySelector('p')?.textContent).toContain("couldn't start"))
    expect(document.querySelector('iframe')).toBeNull()
    expect(page.reloadPage).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalled()
  })
})
