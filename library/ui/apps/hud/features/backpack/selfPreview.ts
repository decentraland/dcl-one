// What the HUD says about a self-preview session: it lists unpublished or chosen items, and saves
// nothing the player changes.

import type { SelfPreviewFailure } from '@explorer-core/engine/protocol'

export interface SelfPreviewState {
  active: boolean
  failures: SelfPreviewFailure[]
}

export const SELF_PREVIEW_INACTIVE: SelfPreviewState = { active: false, failures: [] }

export const SELF_PREVIEW_NOTICE = 'You are previewing unpublished items. Changes to your avatar and profile are not saved.'

/** What an outfit save or delete says in a session that saves nothing. */
export const SELF_PREVIEW_OUTFIT_REFUSAL = 'Outfits are not saved while previewing unpublished items.'

/** The landing toast's key. */
export const SELF_PREVIEW_TOAST = 'self-preview'
