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

const FAILURE_REASON: Record<'no-access' | 'not-found' | 'unavailable', string> = {
  'no-access': 'your account has no access to it',
  'not-found': 'it was not found',
  unavailable: 'the Builder could not be reached'
}

// What the player can act on is said whatever else failed.
export const SELF_PREVIEW_CLOCK_NOTICE = "Check your device's date and time, then reopen the preview."
export const SELF_PREVIEW_WALLET_NOTICE = "Preview isn't available for this wallet type."

/** The notice's second line when a builder collection could not be loaded, or null when all were. */
export function failureNotice(failures: SelfPreviewFailure[]): string | null {
  if (failures.length === 0) return null
  if (failures.some((f) => f.reason === 'clock')) return SELF_PREVIEW_CLOCK_NOTICE
  if (failures.some((f) => f.reason === 'wallet-unsupported')) return SELF_PREVIEW_WALLET_NOTICE
  if (failures.length > 1) return `${failures.length} collections could not be loaded.`
  const reason = failures[0].reason as keyof typeof FAILURE_REASON
  return `A collection could not be loaded: ${FAILURE_REASON[reason]}.`
}
