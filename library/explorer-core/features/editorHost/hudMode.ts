// What the HUD keeps while the scene editor is on the page: nothing of its chrome in 'edit',
// a player's minimum in 'play', everything when 'off'.
export type EditorHudMode = 'off' | 'edit' | 'play'

export function hudActsOn(mode: EditorHudMode, action: string): boolean {
  if (mode === 'off' || action === 'Cancel') return true
  return mode === 'play' && (action === 'Emote' || action.startsWith('QuickEmote'))
}
