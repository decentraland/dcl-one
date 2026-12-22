// DOMAIN: the session when the web engine fails to start. The boot module does not load, its
// initialisation rejects (the GPU refused included), a panic comes before the first frame, or a
// launched engine never draws its first frame: each ends on the crash screen's start-up error
// ('launch': Reload, no dismiss) instead of a loading bar that stays up for ever.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { ENGINE_FIRST_FRAME_MS } from '@explorer-core/engine/startupWatch'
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

/** An engine ready to launch that, once launched, draws (or never draws) a first frame. */
class Launching extends FakeDriver {
  launched = false
  drawn = false
  engineReady(): boolean {
    return true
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
