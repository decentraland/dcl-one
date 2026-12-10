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

  it('1.6: re-probes on sign-in and surfaces RealmErrorModal when checkRealm returns 404', async () => {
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
    // Non-ok prefetches are re-probed once at sign-in so transient mount-time failures are not fatal.
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('1.6: recovers when a hoisted mount-time checkRealm transiently fails and succeeds at sign-in', async () => {
    history.replaceState(null, '', '/?realm=https://flaky-world.test')
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('transient timeout'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ healthy: true }), { status: 200 }))

    const driver = new BootTestDriver()
    const h = renderSession(undefined, driver)

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))

    act(() => driver.pushBoot({ ready: true, progress: 100, step: null }))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())

    await waitFor(() => expect(driver.launched).toHaveLength(1))
    expect(driver.launched[0]?.realm).toBe('https://flaky-world.test')
    expect(h.session().fatalError).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(2)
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

  it('reveal race: pre-login visible=false + playerReady followed by visible=true never flashes world', async () => {
    history.replaceState(null, '', '/?position=0,0')
    const driver = new BootTestDriver()
    driver.ready = true
    const h = renderSession(undefined, driver)

    await waitFor(() => expect(h.session().login.engineReady).toBe(true))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))

    // Pre-login snapshot from oow.rs while wallet is unset reports visible=false.
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: false, title: '', pendingAssets: null } })
    })
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().phase).toBe('entering'))

    vi.useFakeTimers()

    // Even if playerReady arrives 1 frame ahead of sceneLoading visible=true, synchronous
    // render-settle hold prevents any 1-frame flash of phase='world'.
    act(() => {
      driver.emit({ kind: 'event', name: 'playerReady' })
    })
    expect(h.session().phase).toBe('entering')
    act(() => {
      vi.advanceTimersByTime(20)
    })
    expect(h.session().phase).toBe('entering')

    // OutOfWorld activates and keeps loader held until scene actually finishes loading.
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: true, realmConnected: true, title: 'Target', pendingAssets: 3 } })
    })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(h.session().phase).toBe('entering')

    // Target finishes loading -> settles and reveals cleanly.
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
    })
    expect(h.session().phase).toBe('entering')
    act(() => {
      vi.advanceTimersByTime(60)
    })
    expect(h.session().phase).toBe('world')
  })

  it('reveal race: fast scene without visible=true still waits for renderBusy() shaders before revealing', async () => {
    history.replaceState(null, '', '/?position=0,0')
    const driver = new BootTestDriver()
    driver.ready = true
    driver.busy = true
    const h = renderSession(undefined, driver)

    await waitFor(() => expect(h.session().login.engineReady).toBe(true))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().phase).toBe('entering'))

    vi.useFakeTimers()
    // Scene loads so fast that React only ever observes visible=false (never visible=true).
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
      driver.emit({ kind: 'event', name: 'playerReady' })
    })
    // Must stay held while shaders compile (renderBusy() === true)!
    expect(h.session().phase).toBe('entering')
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(h.session().phase).toBe('entering')

    // Once shaders finish, reveals cleanly on next poll tick.
    driver.busy = false
    act(() => {
      vi.advanceTimersByTime(60)
    })
    expect(h.session().phase).toBe('world')
  })

  it('reveal race: Lobby WorldHold (visible=false + playerReady) never poisons reveal or flashes world on pickDestination', async () => {
    history.replaceState(null, '', '/')
    const driver = new BootTestDriver()
    driver.ready = true
    driver.busy = true
    const h = renderSession(undefined, driver)

    await waitFor(() => expect(h.session().login.engineReady).toBe(true))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().phase).toBe('lobby'))

    vi.useFakeTimers()
    // In Lobby with WorldHold active, oow.rs reports visible=false and playerReady=true.
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: false, title: '', pendingAssets: null } })
      driver.emit({ kind: 'event', name: 'playerReady' })
    })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(h.session().phase).toBe('lobby')

    // Pick destination -> must transition to 'entering' (NEVER flash 'world'!).
    act(() => {
      h.session().pickDestination({ kind: 'parcel', x: 0, y: 0 })
    })
    expect(h.session().phase).toBe('entering')

    // Travel succeeds, OutOfWorld reports visible=true, then visible=false while shaders compile.
    act(() => {
      driver.emit({ kind: 'travelResult', travelId: 1, ok: true, realm: 'https://realm-provider.decentraland.org/main' })
      driver.emit({ kind: 'sceneLoading', state: { visible: true, realmConnected: true, title: 'Genesis', pendingAssets: 1 } })
    })
    expect(h.session().phase).toBe('entering')

    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
    })
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(h.session().phase).toBe('entering')

    // Once shaders finish, reveals cleanly with fast initial-arrival floor (NOT poisoned by Lobby!).
    driver.busy = false
    act(() => {
      vi.advanceTimersByTime(60)
    })
    expect(h.session().phase).toBe('world')
  })

  it('reveal race: signOut resets sceneLoading and reveal state cleanly for next login', async () => {
    history.replaceState(null, '', '/?position=0,0')
    const driver = new BootTestDriver()
    driver.ready = true
    const h = renderSession(undefined, driver)

    await waitFor(() => expect(h.session().login.engineReady).toBe(true))
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().phase).toBe('entering'))

    vi.useFakeTimers()
    act(() => {
      driver.emit({ kind: 'sceneLoading', state: { visible: true, realmConnected: true, title: '', pendingAssets: null } })
      driver.emit({ kind: 'event', name: 'playerReady' })
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
    })
    act(() => {
      vi.advanceTimersByTime(60)
    })
    expect(h.session().phase).toBe('world')

    // Sign out must clear sceneLoading so next login cannot inherit stale visible=false.
    act(() => {
      h.session().logout()
    })
    expect(h.session().phase).toBe('login')
    expect(h.session().sceneLoading).toBeNull()
    expect(h.session().playerReady).toBe(false)
  })
})
