// DOMAIN: the session when the web engine fails to start. The boot module does not load, its
// initialisation rejects (the GPU refused included), a panic comes before the first frame, or a
// launched engine never draws its first frame: each ends on the crash screen's start-up error
// ('launch': Reload, no dismiss) instead of a loading bar that stays up for ever.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { ENGINE_BOOT_STALL_MS, ENGINE_FIRST_FRAME_MS, ENGINE_PANIC_WINDOW_MS } from '@explorer-core/engine/startupWatch'
import { FakeDriver, renderSession } from '../harness'

/** An engine whose boot the page reports failed, as boot.js or the HUD's injection of it does. */
class FailedBoot extends FakeDriver {
  constructor(private readonly failure: string) {
    super()
  }
  engineReady(): boolean {
    return false
  }
  loadProgress(): number {
    return 42
  }
  bootFailure(): string | null {
    return this.failure
  }
}

/** An engine ready to launch (unless `ready` says not yet) that, once launched, draws (or never
 *  draws) a first frame. */
class Launching extends FakeDriver {
  launched = false
  drawn = false
  ready = true
  panic: string | null = null
  engineReady(): boolean {
    return this.ready
  }
  enginePanic(): { message: string } | null {
    return this.panic == null ? null : { message: this.panic }
  }
  launch(): void {
    this.launched = true
  }
  engineFirstFrame(): boolean {
    return this.drawn
  }
}

afterEach(() => {
  vi.useRealTimers()
  window.history.replaceState(null, '', '/')
})

describe('a web engine that fails to start', () => {
  it.each([
    ['the boot module does not load', "The engine's files could not be downloaded (engine/boot.js or a module it imports)."],
    ['its initialisation rejects', 'The engine could not start: WASM fetch failed: 404 Not Found'],
    ['the GPU set-up is refused', 'The engine could not start: Unable to find a GPU!']
  ])('shows the start-up error when %s', async (_, failure) => {
    const h = renderSession(undefined, new FailedBoot(failure))
    await waitFor(() => expect(h.session().fatalError).toEqual({ message: failure, source: 'launch' }))
  })

  it.each(['realm', 'runtime'])('shows the start-up error over a %s error the player could dismiss', async (sim) => {
    window.history.replaceState(null, '', `/?simerror=${sim}`)
    const h = renderSession(undefined, new FailedBoot('The engine could not start: no'))
    await waitFor(() => expect(h.session().fatalError).toEqual({ message: 'The engine could not start: no', source: 'launch' }))
  })

  it('shows the start-up error when a launched engine draws no first frame within the limit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const driver = new Launching()
    const h = renderSession(undefined, driver)
    // a visitor with no session gets the engine launched as soon as it is ready
    await waitFor(() => expect(driver.launched).toBe(true))
    expect(h.session().fatalError).toBeNull()

    act(() => vi.advanceTimersByTime(ENGINE_FIRST_FRAME_MS + 2000))

    expect(h.session().fatalError).toMatchObject({ source: 'launch', message: expect.stringMatching(/did not start drawing/) })
  })

  it('takes that error back when a slow engine draws its first frame after the limit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const driver = new Launching()
    const h = renderSession(undefined, driver)
    await waitFor(() => expect(driver.launched).toBe(true))
    act(() => vi.advanceTimersByTime(ENGINE_FIRST_FRAME_MS + 2000))
    expect(h.session().fatalError).toMatchObject({ source: 'launch' })

    driver.drawn = true
    act(() => vi.advanceTimersByTime(400))

    expect(h.session().fatalError).toBeNull()
  })

  it('takes the error of a stalled boot back when the engine gets ready, and launches it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const driver = new Launching()
    driver.ready = false
    const h = renderSession(undefined, driver)
    act(() => vi.advanceTimersByTime(ENGINE_BOOT_STALL_MS + 2000))
    expect(h.session().fatalError).toMatchObject({ source: 'launch', message: expect.stringMatching(/stopped loading/) })

    driver.ready = true
    act(() => vi.advanceTimersByTime(400))

    expect(h.session().fatalError).toBeNull()
    await waitFor(() => expect(driver.launched).toBe(true))
  })

  it('shows a panic of the launched engine over the crash that came with it', async () => {
    const driver = new Launching()
    const h = renderSession(undefined, driver)
    await waitFor(() => expect(driver.launched).toBe(true))
    act(() => {
      ;(window as Window & { __onEngineCrash?: (message: string, source: string) => void }).__onEngineCrash?.('[gpu fatal] device lost', 'gpu')
      driver.panic = 'panicked at src/lib.rs:1:1'
    })
    await waitFor(() => expect(h.session().fatalError).toEqual({ message: 'panicked at src/lib.rs:1:1', source: 'launch' }))
  })

  it("signs in again on a link's page though the running engine has panicked since its start-up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    window.history.replaceState(null, '', '/?position=10,20')
    class RefusesOnce extends Launching {
      launches = 0
      launch(): void {
        super.launch()
        this.launches++
        this.drawn = true
      }
      async loginGuest(): Promise<void> {
        await super.loginGuest()
        if (this.calls.filter((c) => c === 'loginGuest').length === 1) throw 'profile fetch failed'
      }
    }
    const driver = new RefusesOnce()
    const h = renderSession({ userId: null }, driver)
    await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().login.error).toBe('profile fetch failed'))
    act(() => vi.advanceTimersByTime(ENGINE_PANIC_WINDOW_MS + 1000))
    // an asset loader's: the engine goes on
    driver.panic = 'panicked at src/loader.rs:1:1'

    act(() => h.session().login.exploreAsGuest())

    await waitFor(() => expect(driver.calls.filter((c) => c === 'loginGuest')).toHaveLength(2))
    expect(h.session().fatalError).toBeNull()
    expect(driver.launches).toBe(1)
  })

  it('shows a crash of the running engine over an error that is none', async () => {
    window.history.replaceState(null, '', '/?simerror=realm')
    const h = renderSession()
    await waitFor(() => expect(h.session().fatalError).toMatchObject({ source: 'realm' }))
    act(() => {
      ;(window as Window & { __onEngineCrash?: (message: string, source: string) => void }).__onEngineCrash?.('engine stalled', 'watchdog')
    })
    expect(h.session().fatalError).toEqual({ message: 'engine stalled', source: 'runtime' })
  })

  it('keeps the cause of a crash the engine died of for want of memory', async () => {
    window.history.replaceState(null, '', '/?simerror=realm')
    const h = renderSession()
    await waitFor(() => expect(h.session().fatalError).toMatchObject({ source: 'realm' }))
    act(() => {
      ;(window as Window & { __onEngineCrash?: (message: string, source: string, cause?: 'memory') => void }).__onEngineCrash?.('unreachable', 'engine worker', 'memory')
    })
    expect(h.session().fatalError).toEqual({ message: 'unreachable', source: 'runtime', cause: 'memory' })
  })

  it('shows nothing for a launched engine that drew its first frame', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const driver = new Launching()
    const h = renderSession(undefined, driver)
    await waitFor(() => expect(driver.launched).toBe(true))
    driver.drawn = true

    act(() => vi.advanceTimersByTime(ENGINE_FIRST_FRAME_MS * 2))

    expect(h.session().fatalError).toBeNull()
  })
})
