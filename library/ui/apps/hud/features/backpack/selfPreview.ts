// What the HUD says about a self-preview session: it lists unpublished or chosen items, and saves
// nothing the player changes.

export interface SelfPreviewState {
  active: boolean
}

export const SELF_PREVIEW_INACTIVE: SelfPreviewState = { active: false }

export const SELF_PREVIEW_NOTICE = 'You are previewing unpublished items. Changes to your avatar and profile are not saved.'

/** The landing toast's key. */
export const SELF_PREVIEW_TOAST = 'self-preview'
