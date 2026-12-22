// The web engine's start-up, watched from the boot module's injection to the first frame. The crash
// watchdog in deploy/web/engine/boot.js only arms on the engine's first heartbeat, so before that a
// failure (the module not loading, its initialisation rejecting, the GPU refused, a silent stall)
// had no one to report it and left the loading bar up for ever. The session checks this on its boot
// poll and shows the start-up error ('launch' on the crash screen, with Reload) for what it returns.

/** How long the boot's loader may report nothing before it counts as stalled. The download reports
 *  every chunk it receives, so a slow one never gets near it. Only the steps that report nothing
 *  while they run can: the wasm compile, engine_init, and the render worker's GPU cache warm-up,
 *  which compiles every pipeline the cache holds. None is measured on a slow machine, so the limit
 *  is well past anything a working boot is expected to take: a false alarm stops a boot that would
 *  have finished, while a late one only keeps a dead bar up a little longer. */
export const ENGINE_BOOT_STALL_MS = 120_000

/** How long a launched engine may take to draw its first frame (its first heartbeat). Building the
 *  app runs before the first frame, with no progress reported; once running, the crash watchdog
 *  calls 16 s without a frame a hang. The first frame gets several times that, since it was not
 *  measured on a slow machine either. */
export const ENGINE_FIRST_FRAME_MS = 60_000

/** The longest gap between two checks that counts as waiting. A throttled background tab or a
 *  sleeping laptop leaves a long gap in which the engine could not run either: counting it whole
 *  would report a stall the moment the page wakes. */
const MAX_COUNTED_GAP_MS = 1_000

/** What the page tells about the engine's start-up at one check. */
export interface StartupState {
  /** A failure the page saw (the boot module, its initialisation, the GPU set-up), or null. */
  failure: string | null
  /** The engine's last panic text, or null. */
  panic: string | null
  /** How many times the boot's loader has reported, and its current step. Not the progress it shows:
   *  that is rounded, and does not move while a wasm of unknown size downloads. */
  reports: number
  step: string | null
  /** Ready to be launched: the wasm compiled and the GPU cache warm. */
  ready: boolean
  launched: boolean
  /** The engine drew its first frame (its first heartbeat). */
  firstFrame: boolean
  /** The page is shown: time while it is hidden is not counted. */
  visible: boolean
}

export interface StartupWatch {
  /** The start-up error to show for `state` at `now` (ms), or null while the start-up is fine. */
  check(state: StartupState, now: number): string | null
  /** True once the start-up is over: the engine drew its first frame. */
  settled(state: StartupState): boolean
}

export function createStartupWatch(): StartupWatch {
  let lastCheck: number | null = null
  let waited = 0
  // what the wait is measured against: the boot's last report, or the launch
  let mark: string | null = null

  return {
    settled: (state) => state.firstFrame,
    check(state, now) {
      if (state.firstFrame) return null
      if (state.failure != null) return state.failure
      if (state.panic != null) return state.panic

      const gap = lastCheck == null ? 0 : Math.min(Math.max(now - lastCheck, 0), MAX_COUNTED_GAP_MS)
      lastCheck = now
      const current = state.launched ? 'launched' : state.ready ? 'ready' : `boot:${state.step ?? ''}:${state.reports}`
      if (current !== mark) {
        mark = current
        waited = 0
        return null
      }
      if (state.visible) waited += gap

      if (state.launched) {
        if (waited >= ENGINE_FIRST_FRAME_MS)
          return `The engine did not start drawing within ${ENGINE_FIRST_FRAME_MS / 1000} seconds of its launch.`
      } else if (!state.ready && waited >= ENGINE_BOOT_STALL_MS) {
        return `The engine stopped loading: no progress for ${ENGINE_BOOT_STALL_MS / 1000} seconds${state.step != null ? ` (at its ${state.step} step)` : ''}.`
      }
      return null
    }
  }
}
