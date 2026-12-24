// DOMAIN: the web engine's start-up, from the boot module's injection to the first frame. Every way
// it fails ends in an error the player can see; none of them leaves the loading bar up for ever.

import { describe, expect, it } from 'vitest'
import { createStartupWatch, ENGINE_BOOT_STALL_MS, ENGINE_FIRST_FRAME_MS, ENGINE_PANIC_WINDOW_MS, type StartupState, type StartupTrouble } from '../engine/startupWatch'

const booting = (over: Partial<StartupState> = {}): StartupState => ({
  failure: null,
  panic: null,
  reports: 10,
  progress: 0,
  step: 'download',
  ready: false,
  launched: false,
  firstFrame: false,
  inWorld: false,
  visible: true,
  ...over
})

/** Checks the state every `every` ms for `ms`, as the session's poll does; the first trouble it reports. */
function run(watch: ReturnType<typeof createStartupWatch>, clock: { now: number }, ms: number, state: (t: number) => StartupState, every = 200): StartupTrouble | null {
  const end = clock.now + ms
  while (clock.now < end) {
    clock.now += every
    const trouble = watch.check(state(clock.now), clock.now)
    if (trouble != null) return trouble
  }
  return null
}

describe('the engine start-up watch', () => {
  it('reports a boot the page saw fail (the module did not load, or its initialisation rejected) at once', () => {
    const watch = createStartupWatch()
    const failure = "The engine's files could not be downloaded."
    expect(watch.check(booting({ failure }), 0)).toEqual({ failure })
  })

  it('reports a panic before the first frame at once', () => {
    const watch = createStartupWatch()
    const panic = 'panicked at src/lib.rs:1:1:\nUnable to find a GPU!'
    expect(watch.check(booting({ panic }), 0)).toEqual({ failure: panic })
    // the call it trapped fails too, with nothing but the trap's own text
    expect(watch.check(booting({ panic, failure: 'The engine could not start: unreachable' }), 0)).toEqual({ failure: panic })
  })

  it('reports a boot that shows no progress for the limit', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    watch.check(booting(), clock.now)
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS - 1000, () => booting())).toBeNull()
    expect(run(watch, clock, 2000, () => booting())).toEqual({ stall: expect.stringMatching(/stopped loading/) })
  })

  it('waits as long as the boot moves, however slowly', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    // one chunk a minute: slow, never stalled
    const slow = (t: number) => booting({ reports: Math.floor(t / 60_000) })
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 5, slow)).toBeNull()
    // a new step counts as progress too
    const from = clock.now
    const steps = (t: number) => booting({ step: t - from < ENGINE_BOOT_STALL_MS * 0.9 ? 'compile' : 'init' })
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 1.5, steps)).toBeNull()
  })

  it('takes the progress for movement where an older boot.js counts no reports', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    const slow = (t: number) => booting({ reports: 0, progress: Math.floor(t / 60_000) })
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 5, slow)).toBeNull()
  })

  it('looks for a panic after the launch, and for no first frame, where the page cannot tell one', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    const waiting = booting({ ready: true, step: null, firstFrame: undefined })
    run(watch, clock, 1000, () => waiting)
    expect(watch.settled(waiting)).toBe(false)
    const launched = { ...waiting, launched: true }
    run(watch, clock, ENGINE_PANIC_WINDOW_MS - 1000, () => launched)
    expect(watch.settled(launched)).toBe(false)
    expect(watch.check({ ...launched, panic: 'panicked' }, clock.now)).toEqual({ failure: 'panicked' })
    expect(run(watch, clock, ENGINE_FIRST_FRAME_MS * 2, () => launched)).toBeNull()
    expect(watch.settled(launched)).toBe(true)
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
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS * 3, () => booting({ ready: true, step: null }))).toBeNull()
  })

  it('reports a launched engine that draws no first frame within the limit, counted from the launch', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    // a long wait on the sign-in screen first: it does not count against the first frame
    run(watch, clock, ENGINE_FIRST_FRAME_MS * 2, () => booting({ ready: true, step: null }))
    const launched = () => booting({ ready: true, step: null, launched: true })
    expect(run(watch, clock, ENGINE_FIRST_FRAME_MS - 1000, launched)).toBeNull()
    expect(run(watch, clock, 2000, launched)).toEqual({ stall: expect.stringMatching(/did not start drawing/) })
  })

  it.each([
    ['the loader reports again', booting({ reports: 11 })],
    ['the engine is ready', booting({ ready: true, step: null })]
  ])('withdraws the stall of a slow boot once %s', (_, moved) => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    expect(run(watch, clock, ENGINE_BOOT_STALL_MS + 1000, () => booting())).not.toBeNull()
    expect(watch.check(booting(), (clock.now += 200))).not.toBeNull()
    expect(watch.check(moved, (clock.now += 200))).toBeNull()
  })

  it('withdraws the stall of a slow launch once its first frame comes', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    const launched = booting({ ready: true, step: null, launched: true })
    expect(run(watch, clock, ENGINE_FIRST_FRAME_MS + 1000, () => launched)).not.toBeNull()
    const drawn = { ...launched, firstFrame: true }
    expect(watch.check(drawn, (clock.now += 200))).toBeNull()
    expect(watch.settled(drawn)).toBe(true)
  })

  it('still reports a panic in the moment after the first frame, then stops watching', () => {
    const watch = createStartupWatch()
    const clock = { now: 0 }
    const drawn = booting({ ready: true, step: null, launched: true, firstFrame: true })
    expect(run(watch, clock, ENGINE_PANIC_WINDOW_MS - 1000, () => drawn)).toBeNull()
    expect(watch.settled(drawn)).toBe(false)
    expect(watch.check({ ...drawn, panic: 'panicked' }, clock.now)).toEqual({ failure: 'panicked' })
    expect(run(watch, clock, 1200, () => drawn)).toBeNull()
    expect(watch.settled(drawn)).toBe(true)
    expect(watch.check({ ...drawn, panic: 'panicked' }, clock.now)).toBeNull()
  })

  it('stops watching once the world is reached', () => {
    const watch = createStartupWatch()
    const entered = booting({ ready: true, step: null, launched: true, firstFrame: true, inWorld: true })
    expect(watch.check({ ...entered, panic: 'panicked' }, 0)).toBeNull()
    expect(watch.settled(entered)).toBe(true)
    expect(watch.settled(booting())).toBe(false)
  })
})
