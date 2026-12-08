import type { AiSharingView } from '/shared/types/ai';
import {
  AI_SHARING_CONSENT_VERSION,
  consentFor,
  hasSharingConsent,
  type AiSharingConsent,
  type AiSharingPending,
} from '/shared/types/ai-sharing';

import { AuthServerProvider } from '/@/lib/auth';
import * as api from '/@/lib/aiSharingApi';
import { FeatureFlag } from '/@/modules/store/featureFlags/types';
import type { AppState } from '/@/modules/store';

export const currentWallet = (): string | null =>
  AuthServerProvider.getAccount()?.toLowerCase() ?? null;

export const isSharingFeatureOn = (state: AppState): boolean =>
  state.featureFlags.flags[FeatureFlag.AI_PROMPT_SHARING] === true &&
  api.isConfigured() &&
  !state.aiSharing.versionMismatch;

export const selectSharingConsent = (
  state: AppState,
  wallet: string | null = currentWallet(),
): AiSharingConsent | undefined => consentFor(state.workspace.settings?.aiDataSharing, wallet);

export const canManageSharing = (state: AppState, wallet: string | null): boolean =>
  isSharingFeatureOn(state) ||
  (api.isConfigured() && selectSharingConsent(state, wallet) !== undefined);

export function shouldShareTurn(state: AppState): boolean {
  if (!isSharingFeatureOn(state)) return false;
  if (!hasSharingConsent(selectSharingConsent(state))) return false;
  const session = state.ai.sessions.find(s => s.id === state.ai.currentSessionId);
  return session?.shareExcluded !== true;
}

export function selectSharingView(state: AppState, wallet: string | null): AiSharingView {
  const session = state.ai.sessions.find(s => s.id === state.ai.currentSessionId);
  const conversationExcluded = session?.shareExcluded === true;
  if (!isSharingFeatureOn(state)) return { status: 'hidden', conversationExcluded };
  const consent = selectSharingConsent(state, wallet);
  if (hasSharingConsent(consent)) {
    const conversationHasShared = state.ai.messages.some(m => m.recordId !== undefined);
    return { status: 'on', conversationExcluded, conversationHasShared };
  }
  const notAskedYet =
    consent === undefined ||
    (consent.consent === 'granted' && consent.version < AI_SHARING_CONSENT_VERSION);
  const hasReply = state.ai.messages.some(
    m => m.role === 'assistant' && m.done && !m.error && !m.cancelled,
  );
  if (!notAskedYet || state.aiSharing.notNow || !hasReply) {
    return { status: 'hidden', conversationExcluded };
  }
  return { status: wallet !== null ? 'ask' : 'signin', conversationExcluded };
}

export const selectBackoff = (state: AppState, wallet: string) =>
  state.aiSharing.backoff[wallet] ?? { failures: 0, nextUploadAt: 0 };

export const selectPending = (state: AppState, wallet: string | null): AiSharingPending =>
  (wallet !== null ? state.workspace.settings?.aiSharingPending?.[wallet] : undefined) ?? {};
