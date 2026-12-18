// DOMAIN: the web engine's start-up, from the boot module's injection to the first frame. Every way
// it fails ends in an error the player can see; none of them leaves the loading bar up for ever.

import { describe, expect, it } from 'vitest'
import { createStartupWatch, ENGINE_BOOT_STALL_MS, ENGINE_FIRST_FRAME_MS, type StartupState } from '../engine/startupWatch'

const booting = (over: Partial<StartupState> = {}): StartupState => ({
  failure: null,
  panic: null,
  progress: 10,
  step: 'download',
  ready: false,
  launched: false,
  firstFrame: false,
  visible: true,
  ...over
})

/** Checks the state every `every` ms for `ms`, as the session's poll does; the first message it reports. */
function run(watch: ReturnType<typeof createStartupWatch>, clock: { now: number }, ms: number, state: (t: number) => StartupState, every = 200): string | null {
  const end = clock.now + ms
  while (clock.now < end) {
    clock.now += every
    const message = watch.check(state(clock.now), clock.now)
    if (message != null) return message
  }
  return null
}

describe('the engine start-up watch', () => {
  it('reports a boot the page saw fail (the module did not load, or its initialisation rejected) at once', () => {
    const watch = createStartupWatch()
    const failure = "The engine's files could not be downloaded."
    expect(watch.check(booting({ failure }), 0)).toBe(failure)
  })

  it('reports a panic before the first frame at once', () => {
    const watch = createStartupWatch()
    expect(watch.check(booting({ panic: 'panicked at src/lib.rs:1:1:\nUnable to find a GPU!' }), 0)).toContain('Unable to find a GPU!')
  })

  it('reports a boot that shows no progress for the limit', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    watch.check(booting(), clock.now)
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS - 1000, () => booting())).toBeNull()
    expect(run(watch, clock, 2000, () => booting())).toMatch(/stopped loading/)
  })

  it('waits as long as the boot moves, however slowly', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    // one percent a minute: slow, never stalled
    const slow = (t: number) => booting({ progress: Math.floor(t / 60_000) })
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 5, slow)).toBeNull()
    // a new step counts as progress too
    const from = clock.now
    const steps = (t: number) => booting({ progress: 80, step: t - from < ENGINE_BOOT_STALL_MS * 0.9 ? 'compile' : 'init' })
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 1.5, steps)).toBeNull()
  })

  it('does not count time while the page is hidden, nor a gap such as a sleeping laptop', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    watch.check(booting(), clock.now)
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 3, () => booting({ visible: false }))).toBeNull()
    // one check an hour later: the gap counts as a moment, not an hour
    clock.now += 3_600_000
    expect(watch.check(booting(), clock.now)).toBeNull()
  })

  it('never times out while a ready engine waits for the player to launch it', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 3, () => booting({ ready: true, progress: 100, step: null }))).toBeNull()
  })

  it('reports a launched engine that draws no first frame within the limit, counted from the launch', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    // a long wait on the sign-in screen first: it does not count against the first frame
    run(watch, clock, ENGINE_FIRST_FRAME_MS * 2, () => booting({ ready: true, progress: 100, step: null }))
    const launched = () => booting({ ready: true, progress: 100, step: null, launched: true })
    expect(run(watch, clock, ENGINE_FIRST_FRAME_MS - 1000, launched)).toBeNull()
    expect(run(watch, clock, 2000, launched)).toMatch(/did not start drawing/)
  })

  it('stops watching once the first frame came', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    const drawn = () => booting({ ready: true, progress: 100, step: null, launched: true, firstFrame: true })
    expect(run(watch, clock, ENGINE_FIRST_FRAME_MS * 3, drawn)).toBeNull()
    expect(watch.settled(drawn())).toBe(true)
    expect(watch.settled(booting())).toBe(false)
  })
})
