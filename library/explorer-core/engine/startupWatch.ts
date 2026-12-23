// The web engine's start-up, watched from the boot module's injection to the first frame. The crash
// watchdog in deploy/web/engine/boot.js only arms on the engine's first heartbeat, so before that a
// failure (the module not loading, its initialisation rejecting, the GPU refused, a silent stall)
// had no one to report it and left the loading bar up for ever. The session checks this on its boot
// poll and shows the start-up error ('launch' on the crash screen, with Reload) for what it returns:
// a failure is final, a stall only until the engine moves again.

/** How long the boot's loader may report nothing before it counts as stalled. The wasm's
 *  download reports every chunk it receives, so a slow one never gets near it. Only the phases that
 *  report nothing while they last can: the download of boot.js and all it imports, which comes before
 *  its first report, the wait for the wasm's first byte, the wasm compile, engine_init, and the render
 *  worker's GPU cache warm-up, which compiles every pipeline the cache holds. None is measured on a
 *  slow machine or connection, so the limit is well past anything a working boot is expected to take,
 *  and the error it raises is withdrawn when the boot moves after all. */
export const ENGINE_BOOT_STALL_MS = 120_000

/** How long a launched engine may take to draw its first frame (its first heartbeat). Building the
 *  app runs before the first frame, with no progress reported; once running, the crash watchdog
 *  calls 16 s without a frame a hang. The first frame gets several times that, since it was not
 *  measured on a slow machine either. */
export const ENGINE_FIRST_FRAME_MS = 60_000

/** How long after its launch a panic still counts as the engine's start-up failing, when it drew its
 *  first frame by then: the app's own set-up can panic a moment after launch() returned. Past it, or
 *  once the world is reached, a panic is the crash watchdog's to report. */
export const ENGINE_PANIC_WINDOW_MS = 6_000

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
  /** How many times the boot's loader has reported, the progress it shows and its current step. The
   *  progress is rounded, and stands still while a wasm of unknown size downloads; an older boot.js
   *  counts no reports, and then only the progress and the step tell that it moves. */
  reports: number
  progress: number
  step: string | null
  /** Ready to be launched: the wasm compiled and the GPU cache warm. */
  ready: boolean
  launched: boolean
  /** The engine drew its first frame (its first heartbeat); undefined when the page cannot tell. */
  firstFrame: boolean | undefined
  /** The player is in the world. */
  inWorld: boolean
  /** The page is shown: time while it is hidden is not counted. */
  visible: boolean
}

/** What is wrong with the start-up, as the text to show: a `failure` that something reported, which
 *  ends it, or a `stall`, a limit that passed. A slow machine passes one too and then goes on, so a
 *  stall lasts only as long as the checks return it. */
export type StartupTrouble = { failure: string } | { stall: string }

export interface StartupWatch {
  /** What is wrong with the start-up at `now` (ms), or null while it is fine. */
  check(state: StartupState, now: number): StartupTrouble | null
  /** True once the start-up is over, as of the last check: the engine drew its first frame (or the
   *  page cannot tell), and reached the world or is past the time a panic still counts as its
   *  start-up's. */
  settled(state: StartupState): boolean
}

export function createStartupWatch(): StartupWatch {
  let lastCheck: number | null = null
  let waited = 0
  // what the wait is measured against: the boot's last report, or the launch
  let mark: string | null = null

  const settled = (state: StartupState): boolean =>
    state.firstFrame !== false && (state.inWorld || (state.launched && waited >= ENGINE_PANIC_WINDOW_MS))

  return {
    settled,
    check(state, now) {
      const gap = lastCheck == null ? 0 : Math.min(Math.max(now - lastCheck, 0), MAX_COUNTED_GAP_MS)
      lastCheck = now
      const current = state.launched ? 'launched' : state.ready ? 'ready' : `boot:${state.step ?? ''}:${state.reports}:${state.progress}`
      if (current !== mark) {
        mark = current
        waited = 0
      } else if (state.visible) waited += gap

      if (settled(state)) return null
      // a panic first: it also traps the call it happened in, which reports only "unreachable"
      if (state.panic != null) return { failure: state.panic }
      if (state.firstFrame) return null
      if (state.failure != null) return { failure: state.failure }

      if (state.launched) {
        if (state.firstFrame === false && waited >= ENGINE_FIRST_FRAME_MS)
          return { stall: `The engine did not start drawing within ${ENGINE_FIRST_FRAME_MS / 1000} seconds of its launch.` }
      } else if (!state.ready && waited >= ENGINE_BOOT_STALL_MS) {
        return { stall: `The engine stopped loading: no progress for ${ENGINE_BOOT_STALL_MS / 1000} seconds${state.step != null ? ` (at its ${state.step} step)` : ''}.` }
      }
      return null
    }
  }
}
