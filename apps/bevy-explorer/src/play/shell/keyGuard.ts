// The shell's side of the chords the browser keeps from the page. The walk key is left Ctrl and
// forward is W, and Ctrl+W closes the tab: a page cannot stop it (preventDefault is ignored), so
// while the app says a bound Ctrl or Cmd is held (bevy-shell:modifier) the page asks before it goes,
// and a mouse close or a reload at any other time stays silent. The app
// (library/ui/apps/hud/features/browserKeys/browserKeyGuard.tsx) sends the hold, and shows its notice
// after a kept chord.

export interface ShellKeyGuard {
  /** A bound Ctrl or Cmd went down or up in the app (bevy-shell:modifier). */
  modifier(held: unknown): void
  /** The page asks before it goes for this: a bound modifier is held. */
  armed(): boolean
}

export function createShellKeyGuard(): ShellKeyGuard {
  let held = false
  return {
    modifier(value) {
      held = value === true
    },
    armed: () => held
  }
}
