// Session error state, rendered by two surfaces:
// - `launch` / `runtime` / `react` are crashes: <CrashModal/>, a full-screen surface that freezes HUD input (see inputLock) so the screen stays as it was for a bug report.
// - `realm` and `bridge` are not crashes: ordinary popup dialogs (see openRealmError); Escape closes them.

export interface FatalError {
  message: string
  /**
   * 'launch' = boot panic (fatal), 'runtime' = engine crash, 'react' = UI render crash (fatal),
   * 'realm' = world not found (picker), 'bridge' = HUD bridge never answered (world keeps running).
   */
  source: 'launch' | 'runtime' | 'react' | 'realm' | 'bridge'
}

/** Sources <CrashModal/> handles; `realm` and `bridge` are dialogs, not crashes. */
export type CrashSource = Exclude<FatalError['source'], DialogSource>
export type DialogSource = 'realm' | 'bridge'
export const DIALOG_TITLE: Record<DialogSource, string> = {
  realm: 'World not found',
  bridge: 'HUD not connected'
}
export function isDialogSource(source: FatalError['source']): source is DialogSource {
  return source in DIALOG_TITLE
}
