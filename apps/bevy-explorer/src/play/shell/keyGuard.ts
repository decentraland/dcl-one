// The shell's side of the chords the browser keeps from the page. The walk key is left Ctrl and
// forward is W, and Ctrl+W closes the tab: a page cannot stop it (preventDefault is ignored, and the
// page never even hears the W), so while the app says a bound Ctrl or Cmd is held
// (bevy-shell:modifier) the page asks before it goes, and a mouse close or a reload at any other
// time stays silent. When that question came and the page is still here a moment later, the player
// stayed, and the app is told (bevy-shell:browser-chord) so it can say what happened.
//
// In fullscreen Chrome keeps only its own fullscreen keys, so Ctrl+W and the rest already reach the
// engine. There the bound keys and Escape are locked (navigator.keyboard.lock, which only the
// top-level page may call) so that Escape does too: the browser no longer leaves fullscreen on a
// single Escape (holding it does), and the engine asks for it (bevy-shell:exit-fullscreen) when the
// player's Cancel found nothing to close. Escape is locked whatever Cancel is bound to: the engine
// decides what it does, and F11 leaves fullscreen as well. The app
// (library/ui/apps/hud/features/browserKeys/browserKeyGuard.tsx) sends the bound keys and the hold.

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
  /** The page asked before it went because of the hold: the app hears of it if the page stays. */
  asked(): void
  /** The engine's Cancel found the cursor free and nothing to close (bevy-shell:exit-fullscreen). */
  exitFullscreen(): void
}

export interface ShellKeyGuardOptions {
  /** Posts to the app's frame. */
  post: (message: { type: string }) => void
  doc?: Document
  keyboard?: KeyboardLock | undefined
  /** How long after the question the page must still be here: a closed tab never tells the app. */
  delayMs?: number
}

/** A KeyboardEvent code: letters and digits only. */
const CODE = /^[A-Za-z0-9]{1,32}$/
const MAX_CODES = 256

export function createShellKeyGuard({
  post,
  doc = document,
  keyboard = (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard,
  delayMs = 1000
}: ShellKeyGuardOptions): ShellKeyGuard {
  let codes: string[] = []
  let held = false
  let stayed: ReturnType<typeof setTimeout> | null = null

  // Locks the bound keys and Escape while the page is fullscreen. No codes would lock every key, so
  // the lock waits for the app's list.
  const relock = (): void => {
    if (!keyboard) return
    if (doc.fullscreenElement == null || codes.length === 0) {
      keyboard.unlock()
      return
    }
    keyboard.lock(codes.includes('Escape') ? codes : [...codes, 'Escape']).catch((error: unknown) => {
      console.warn('[shell] the keyboard lock was refused:', error)
    })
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
    asked() {
      if (stayed != null) clearTimeout(stayed)
      stayed = setTimeout(() => {
        stayed = null
        post({ type: 'bevy-shell:browser-chord' })
      }, delayMs)
    },
    exitFullscreen() {
      if (doc.fullscreenElement != null) void doc.exitFullscreen().catch(() => {})
    }
  }
}
