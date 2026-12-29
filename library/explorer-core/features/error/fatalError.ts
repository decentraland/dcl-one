// The session's error state, shared by the two very different surfaces that render it:
//
// - `launch` / `runtime` / `react` are CRASHES — something broke. They go to <CrashModal/>, a
//   self-contained full-screen surface above everything that freezes HUD input (see inputLock), so
//   the screen stays exactly as it was for a screenshot/bug report.
// - `realm` and `bridge` are NOT crashes — the world the user asked for doesn't exist, or the HUD's
//   bridge scene never answered while the world itself runs fine. They are ordinary dialogs on the
//   popup layer (see openRealmError): Escape closes them, nothing else is frozen.

export interface FatalError {
  message: string
  /**
   * 'launch' = the engine did not start (fatal), 'runtime' = engine crash (dismissable), 'react' =
   * UI render crash (fatal), 'realm' = the requested ?realm/world doesn't exist (dismissable → picker),
   * 'bridge' = the HUD bridge scene never answered the handshake (dismissable, world keeps running).
   */
  source: 'launch' | 'runtime' | 'react' | 'realm' | 'bridge'
  /** Why a 'runtime' crash happened, where the engine page can tell. */
  cause?: 'memory'
}

/** The crash sources — everything <CrashModal/> handles. `realm` and `bridge` are deliberately not
 *  among them. */
export type CrashSource = Exclude<FatalError['source'], DialogSource>
/** The not-a-crash sources, each shown as a titled dialog on the popup layer. */
export type DialogSource = 'realm' | 'bridge'
export const DIALOG_TITLE: Record<DialogSource, string> = {
  realm: 'World not found',
  bridge: 'HUD not connected'
}
export function isDialogSource(source: FatalError['source']): source is DialogSource {
  return source in DIALOG_TITLE
}

// How much of the session an error ends. After `launch` and `react` nothing runs behind the screen,
// so neither gives way to an error the player could dismiss, back to a loading bar that never ends.
const priority = {
  bridge: 0,
  realm: 1,
  runtime: 2,
  launch: 3,
  react: 3
} satisfies Record<FatalError['source'], number>
/** The error to show when `next` comes while `previous` is up: the one that ends more; the first of
 *  two alike, except that a newer realm or runtime error replaces its own kind. */
export function preferFatalError(previous: FatalError | null, next: FatalError): FatalError {
  if (!previous || priority[next.source] > priority[previous.source]) return next
  if (next.source === previous.source && (next.source === 'runtime' || next.source === 'realm')) return next
  return previous
}
