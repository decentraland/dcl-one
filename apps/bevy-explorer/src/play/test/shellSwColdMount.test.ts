// Cold first-visit shell mount: when the server already sent the shell unisolated
// (!crossOriginIsolated), app.html mounts immediately without waiting for SW activation or
// reloading, while service_worker.js still registers in the background. When the shell IS
// crossOriginIsolated (legacy host / older SW), it must still wait for the SW and reload once,
// and refuse to mount if isolation persists after reload.
import { afterEach, describe, expect, it, vi } from 'vitest'

const page = vi.hoisted(() => ({ reload: vi.fn() }))
vi.mock('@explorer-core/lib/reloadPage', () => ({ reloadPage: page.reload }))
vi.mock('@explorer-core/lib/prefs', async (original) => ({ ...(await original<object>()), migratePrefs: async () => {} }))

afterEach(() => {
  document.body.innerHTML = ''
  sessionStorage.clear()
  page.reload.mockReset()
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

describe('shell service worker cold-visit mount (Sites /play)', () => {
  it('mounts app.html immediately on cold visit when HEAD app.html sends Document-Isolation-Policy, and registers SW in background', async () => {
    vi.stubGlobal('crossOriginIsolated', false)
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(null, { status: 200, headers: { 'Document-Isolation-Policy': 'isolate-and-credentialless' } })
    )
    vi.stubGlobal('fetch', fetchSpy)
    const pending = Object.assign(new EventTarget(), { state: 'installing' }) as unknown as ServiceWorker
    const register = stubServiceWorker({ installing: pending }, null)

    const { mountPlayShell } = await import('../shell/mount')
    mountPlayShell()

    await vi.waitFor(() => expect(document.querySelector('iframe')).not.toBeNull())
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ method: 'HEAD', cache: 'no-store', signal: expect.any(AbortSignal) })
    )
    expect(register).toHaveBeenCalledTimes(1)
    expect(page.reload).not.toHaveBeenCalled()
  })

  it('waits for SW activation and reloads once on cold visit when server does not send Document-Isolation-Policy', async () => {
    vi.stubGlobal('crossOriginIsolated', false)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })))
    const pending = Object.assign(new EventTarget(), { state: 'installing' }) as unknown as ServiceWorker
    const addListener = vi.spyOn(pending, 'addEventListener')
    stubServiceWorker({ installing: pending }, null)

    const { mountPlayShell } = await import('../shell/mount')
    mountPlayShell()

    await vi.waitFor(() => expect(addListener).toHaveBeenCalledWith('statechange', expect.any(Function)))
    expect(document.querySelector('iframe')).toBeNull()
    expect(page.reload).not.toHaveBeenCalled()

    ;(pending as unknown as { state: string }).state = 'activated'
    pending.dispatchEvent(new Event('statechange'))

    await vi.waitFor(() => expect(page.reload).toHaveBeenCalledTimes(1))
    expect(document.querySelector('iframe')).toBeNull()
    expect(sessionStorage.getItem('coi_sw_reloaded')).toBe('true')
  })

  it('waits for SW activation and reloads once when shell is crossOriginIsolated (legacy host)', async () => {
    vi.stubGlobal('crossOriginIsolated', true)
    const pending = Object.assign(new EventTarget(), { state: 'installing' }) as unknown as ServiceWorker
    const addListener = vi.spyOn(pending, 'addEventListener')
    stubServiceWorker({ installing: pending }, null)

    const { mountPlayShell } = await import('../shell/mount')
    mountPlayShell()

    await vi.waitFor(() => expect(addListener).toHaveBeenCalledWith('statechange', expect.any(Function)))
    expect(document.querySelector('iframe')).toBeNull()
    expect(page.reload).not.toHaveBeenCalled()

    ;(pending as unknown as { state: string }).state = 'activated'
    pending.dispatchEvent(new Event('statechange'))

    await vi.waitFor(() => expect(page.reload).toHaveBeenCalledTimes(1))
    expect(document.querySelector('iframe')).toBeNull()
    expect(sessionStorage.getItem('coi_sw_reloaded')).toBe('true')
  })

  it('refuses to mount app.html if shell remains crossOriginIsolated after SW reload', async () => {
    vi.stubGlobal('crossOriginIsolated', true)
    sessionStorage.setItem('coi_sw_reloaded', 'true')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    stubServiceWorker({ active: {} as ServiceWorker }, null)

    const { mountPlayShell } = await import('../shell/mount')
    mountPlayShell()

    await vi.waitFor(() => expect(document.querySelector('p')?.textContent).toContain("couldn't start"))
    expect(document.querySelector('iframe')).toBeNull()
    expect(page.reload).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalled()
  })
})
