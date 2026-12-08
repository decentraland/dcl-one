import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { FakeDriver, renderSession } from '../harness'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  history.replaceState(null, '', '/')
})

class BootTestDriver extends FakeDriver {
  ready = false
  busy = false
  launched: Array<{ realm?: string; position?: string }> = []
  private bootListeners = new Set<(state: { ready: boolean; progress: number; step: string | null }) => void>()

  engineReady(): boolean {
    return this.ready
  }

  onBootUpdate(fn: (state: { ready: boolean; progress: number; step: string | null }) => void): () => void {
    this.bootListeners.add(fn)
    return () => this.bootListeners.delete(fn)
  }

  pushBoot(state: { ready: boolean; progress: number; step: string | null }): void {
    this.ready = state.ready
    for (const fn of this.bootListeners) fn(state)
  }

  launch(realm?: string, position?: string): void {
    this.launched.push({ realm, position })
  }

  renderBusy(): boolean {
    return this.busy
  }
}

describe('Tier 1 web boot parallelism in useEngineSession', () => {
  it('1.5: updates loadProgress/loadStep and engineReady via onBootUpdate without waiting for a polling interval', () => {
    vi.useFakeTimers()
    const driver = new BootTestDriver()
    const h = renderSession(undefined, driver)

    expect(h.session().login.engineReady).toBe(false)

    act(() => driver.pushBoot({ ready: false, progress: 55, step: 'download' }))
    expect(h.session().login.loadProgress).toBe(55)
    expect(h.session().login.loadStep).toBe('download')

    act(() => driver.pushBoot({ ready: true, progress: 100, step: null }))
    expect(h.session().login.engineReady).toBe(true)
    expect(h.session().login.loadProgress).toBe(100)
    expect(h.session().login.loadStep).toBeNull()
  })

  it('1.6: hoists checkRealm(dest.realm) at mount before engineReady/submitted and reuses the result on login', async () => {
    history.replaceState(null, '', '/?realm=https://example-world.test')
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const driver = new BootTestDriver()
    const h = renderSession(undefined, driver)

    // Probe must start immediately at mount, BEFORE engineReady or login submit.
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
    expect(fetchSpy).toHaveBeenCalledWith('https://example-world.test/about', expect.any(Object))
    expect(h.session().login.engineReady).toBe(false)

    act(() => driver.pushBoot({ ready: true, progress: 100, step: null }))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())

    await waitFor(() => expect(driver.launched).toHaveLength(1))
    expect(driver.launched[0]?.realm).toBe('https://example-world.test')
    // Must reuse the hoisted probe rather than firing a second /about request.
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('1.6: surfaces RealmErrorModal when the hoisted checkRealm returns 404', async () => {
    history.replaceState(null, '', '/?realm=https://missing-world.test')
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 404 }))

    const driver = new BootTestDriver()
    const h = renderSession(undefined, driver)

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))

    act(() => driver.pushBoot({ ready: true, progress: 100, step: null }))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())

    await waitFor(() => expect(h.session().fatalError).toMatchObject({ source: 'realm' }))
    expect(h.session().fatalError?.message).toContain("doesn't exist")
    expect(driver.launched).toHaveLength(0)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('1.9: collapses initial arrival reveal hold while honoring renderBusy, and keeps debounce for mid-session crossings', async () => {
    history.replaceState(null, '', '/?position=0,0')
    const driver = new BootTestDriver()
    driver.ready = true
    const h = renderSession(undefined, driver)

    await waitFor(() => expect(h.session().login.engineReady).toBe(true))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(driver.launched).toHaveLength(1))
    await waitFor(() => expect(h.session().phase).toBe('entering'))

    vi.useFakeTimers()
    // Engine begins loading initial scene, shaders still compiling.
    driver.busy = true
    act(() => {
      driver.emit({ kind: 'event', name: 'playerReady' })
      driver.emit({ kind: 'sceneLoading', state: { visible: true, realmConnected: true, title: '', pendingAssets: null } })
    })
    expect(h.session().phase).toBe('entering')

    // Scene finishes loading while shaders are still compiling -> must stay held!
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(h.session().phase).toBe('entering')

    // Shaders finish compiling -> reveals on the next short tick WITHOUT an extra 600 ms REVEAL_DEBOUNCE_MS!
    driver.busy = false
    act(() => {
      vi.advanceTimersByTime(60)
    })
    expect(h.session().phase).toBe('world')

    // Subsequent mid-session parcel crossing must STILL debounce (not drop loader immediately at 350 ms).
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: true, realmConnected: true, title: '', pendingAssets: null } })
    })
    expect(h.session().phase).toBe('entering')
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
    })
    // Past MIN_REVEAL_MS (300 ms) but before REVEAL_DEBOUNCE_MS (600 ms) -> still held!
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(h.session().phase).toBe('entering')
    // Past MIN_REVEAL_MS + REVEAL_DEBOUNCE_MS (900 ms) -> reveals!
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(h.session().phase).toBe('world')
  })
})
