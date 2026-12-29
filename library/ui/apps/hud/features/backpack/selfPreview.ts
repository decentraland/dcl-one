// What the HUD says about a self-preview session: it lists unpublished or chosen items, and saves
// nothing the player changes.

import type { PreviewFailureReason } from '@explorer-core/engine/generated'
import type { SelfPreviewFailure, SelfPreviewUpdateMessage } from '@explorer-core/engine/protocol'

export interface SelfPreviewState {
  active: boolean
  failures: SelfPreviewFailure[]
}

export const SELF_PREVIEW_INACTIVE: SelfPreviewState = { active: false, failures: [] }

export const SELF_PREVIEW_NOTICE = 'You are previewing unpublished items. Changes to your avatar and profile are not saved.'

/** The landing toast's key. */
export const SELF_PREVIEW_TOAST = 'self-preview'

// What the player can act on is said whatever else failed.
export const SELF_PREVIEW_CLOCK_NOTICE = "Check your device's date and time, then reopen the preview."
export const SELF_PREVIEW_WALLET_NOTICE = "Preview isn't available for this wallet type."
export const SELF_PREVIEW_LOGIN_NOTICE = 'Your sign-in has expired. Sign in again, then reopen the preview.'

/** The notice's second line when a builder collection could not be loaded, or null when all were. */
export function failureNotice(failures: SelfPreviewFailure[]): string | null {
  if (failures.length === 0) return null
  if (failures.some((f) => f.reason === 'clock')) return SELF_PREVIEW_CLOCK_NOTICE
  if (failures.some((f) => f.reason === 'login-expired')) return SELF_PREVIEW_LOGIN_NOTICE
  if (failures.some((f) => f.reason === 'wallet-unsupported')) return SELF_PREVIEW_WALLET_NOTICE
  if (failures.length > 1) return `${failures.length} collections could not be loaded.`
  return `A collection could not be loaded: ${failureReason(failures[0].reason)}.`
}

function failureReason(reason: PreviewFailureReason): string {
  switch (reason) {
    case 'no-access':
      return 'your account has no access to it'
    case 'not-found':
      return 'it was not found'
    case 'unavailable':
      return 'the Builder could not be reached'
    case 'clock':
      return "the device's date and time are off"
    case 'wallet-unsupported':
      return "this wallet type can't preview it"
    case 'login-expired':
      return 'your sign-in has expired'
  }
}

/** The key of the toast that says a refresh changed the preview. */
export const SELF_PREVIEW_UPDATE_TOAST = 'self-preview-update'
/** The key of the sticky toast that says the preview stopped updating, apart so an update keeps it. */
export const SELF_PREVIEW_UNREACHABLE_TOAST = 'self-preview-unreachable'

export const SELF_PREVIEW_UNREACHABLE = 'The preview is not updating: the Builder could not be reached.'

/** What the update toast says, or null when it is to come down (the Builder answers again). */
export function updateNotice(update: Omit<SelfPreviewUpdateMessage, 'kind'>): { text: string; error: boolean } | null {
  if (update.error === 'unreachable') return { text: SELF_PREVIEW_UNREACHABLE, error: true }
  const { updated, removed } = update
  if (updated.length === 1 && removed.length === 0) return { text: `Preview updated: ${updated[0]}`, error: false }
  if (updated.length > 0 && removed.length === 0) return { text: `Preview updated: ${updated.length} items`, error: false }
  if (updated.length > 0) return { text: `${updated.length + removed.length} items changed in the preview`, error: false }
  if (removed.length === 1) return { text: `Removed from the preview: ${removed[0]}`, error: false }
  if (removed.length > 1) return { text: `${removed.length} items removed from the preview`, error: false }
  return null
}
