// The shell's side of the chords the browser keeps from the page. The walk key is left Ctrl and
// forward is W, and Ctrl+W closes the tab: a page cannot stop it (preventDefault is ignored), so
// while the app says a bound Ctrl or Cmd is held (bevy-shell:modifier) the page asks before it goes,
// and a mouse close or a reload at any other time stays silent. In fullscreen the bound keys are
// locked (navigator.keyboard.lock, which only the top-level page may call), so Ctrl+W, Ctrl+T and
// the rest reach the engine instead; then the browser no longer leaves fullscreen on Escape either,
// and the engine asks for it (bevy-shell:exit-fullscreen) when the player's Cancel found nothing
// to close. The app (library/ui/apps/hud/features/browserKeys/browserKeyGuard.tsx) sends the bound
// keys and the hold, and shows its notice after a kept chord unless the keys are locked.

/** navigator.keyboard's lock (Chromium only). */
export interface KeyboardLock {
  lock(codes?: string[]): Promise<void>
  unlock(): void
}

export interface ShellKeyGuard {
  /** The app's bound keys, as KeyboardEvent codes (bevy-shell:bindings). */
  bindings(codes: unknown): void
  /** A bound Ctrl or Cmd went down or up in the app (bevy-shell:modifier). */
  modifier(held: unknown): void
  /** The page asks before it goes for this: a bound modifier is held. */
  armed(): boolean
  /** The engine's Cancel found the cursor free and nothing to close (bevy-shell:exit-fullscreen). */
  exitFullscreen(): void
}

export interface ShellKeyGuardOptions {
  /** Posts to the app's frame. */
  post: (message: { type: string; locked: boolean }) => void
  doc?: Document
  keyboard?: KeyboardLock | undefined
}

/** A KeyboardEvent code: letters and digits only. */
const CODE = /^[A-Za-z0-9]{1,32}$/
const MAX_CODES = 256

export function createShellKeyGuard({
  post,
  doc = document,
  keyboard = (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard
}: ShellKeyGuardOptions): ShellKeyGuard {
  let codes: string[] = []
  let held = false
  let locked = false

  const tell = (now: boolean): void => {
    if (now === locked) return
    locked = now
    post({ type: 'bevy-shell:keyboard-lock', locked })
  }
  // Locks the bound keys while the page is fullscreen. No codes would lock every key, so the lock
  // waits for the app's list.
  const relock = (): void => {
    if (!keyboard) return
    if (doc.fullscreenElement == null || codes.length === 0) {
      keyboard.unlock()
      tell(false)
      return
    }
    keyboard.lock(codes).then(
      () => tell(doc.fullscreenElement != null),
      (error: unknown) => {
        console.warn('[shell] the keyboard lock was refused:', error)
        tell(false)
      }
    )
  }
  doc.addEventListener('fullscreenchange', relock)

  return {
    bindings(list) {
      if (!Array.isArray(list)) return
      const next = list.filter((c): c is string => typeof c === 'string' && CODE.test(c)).slice(0, MAX_CODES)
      if (next.join() === codes.join()) return
      codes = next
      if (doc.fullscreenElement != null) relock()
    },
    modifier(value) {
      held = value === true
    },
    armed: () => held,
    exitFullscreen() {
      if (doc.fullscreenElement != null) void doc.exitFullscreen().catch(() => {})
    }
  }
}
