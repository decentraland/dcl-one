import { useCallback, useEffect, useRef, useState } from 'react';

import { shallowEqual } from 'react-redux';
import { ai as aiPreload } from '#preload';

import { useDispatch, useSelector } from '#store';
import type { AiMirrorState, AiSharingView } from '/shared/types/ai';
import { actions as aiActions } from '/@/modules/store/ai';
import type { AiState } from '/@/modules/store/ai/types';
import { recordingAttachmentLabel } from '/@/modules/store/ai/labels';
import { actions as aiSharingActions, selectSharingView } from '/@/modules/store/aiSharing';
import { useAuth } from './useAuth';

// Coalesce mirror pushes to the detached window to at most one per this interval (P2-1).
const MIRROR_THROTTLE_MS = 60;

/** What the editor lends the session; the detached window reaches them as remote commands. */
export type AiSessionHandlers = {
  onClearSelection?: () => void;
  onCloseAssistant?: () => void;
  onToggleRecording?: () => void;
  onCancelRecording?: () => void;
  /** Stop the running recording and send it once transcribed. */
  onSendRecording?: () => void;
};

/** What the detached window shows: the chat on screen, without what waits for another scene. */
function mirrorState({
  aiState: { aside, unsentRecording: _, ...shown },
  projectTitle,
  sharing,
}: {
  aiState: AiState;
  projectTitle?: string;
  sharing: AiSharingView;
}): AiMirrorState {
  return { ...shown, busyElsewhere: aside !== null, projectTitle, sharing };
}

// The AI session engine, mounted once in the editor (main window) whenever the assistant
// is enabled — independent of whether the chat is shown inline or popped out (#1504). It
// owns provider detection and conversation loading, so they keep running while the inline
// panel is hidden (the turn's events are `useAiTurnEvents`, app-wide). It also bridges the
// detached window: it mirrors the store's `ai` slice to it and applies the actions it
// sends back, so the main window stays the single source of truth (no forked store).
export function useAiSession(
  enabled: boolean,
  projectPath: string | undefined,
  handlers: AiSessionHandlers = {},
) {
  const dispatch = useDispatch();
  const aiState = useSelector(state => state.ai);
  const projectTitle = useSelector(state => state.editor.project?.title);
  const locale = useSelector(state => state.translation.locale);
  const { wallet } = useAuth();
  const sharing = useSelector(
    state => selectSharingView(state, wallet?.toLowerCase() ?? null),
    shallowEqual,
  );
  const [detachedOpen, setDetachedOpen] = useState(false);
  const latest = useRef({ aiState, projectTitle, sharing, handlers });
  latest.current = { aiState, projectTitle, sharing, handlers };

  useEffect(() => {
    if (enabled) dispatch(aiActions.fetchProviders());
  }, [enabled, dispatch]);

  // Billing mode decides whether an agent's own sign-in counts (a signed-out CLI still runs
  // turns billed to an API key), so flipping it in Settings must re-detect, or the panel keeps
  // offering an agent whose every turn now fails.
  const apiKeyFromEnv = useSelector(state => state.workspace.settings?.useApiKeyFromEnv ?? false);
  const prevApiKeyFromEnv = useRef(apiKeyFromEnv);
  useEffect(() => {
    if (prevApiKeyFromEnv.current === apiKeyFromEnv) return;
    prevApiKeyFromEnv.current = apiKeyFromEnv;
    if (enabled) dispatch(aiActions.fetchProviders());
  }, [enabled, apiKeyFromEnv, dispatch]);

  // Killing the CLI child when the assistant is turned OFF mid-turn (not on navigate-away —
  // that leaves the turn to finish in its own chat). A running child edits files with
  // bypassPermissions, so a disable must stop it, not just hide the UI.
  const prevEnabled = useRef(enabled);
  useEffect(() => {
    if (prevEnabled.current && !enabled) {
      void aiPreload.stop();
      dispatch(aiActions.stopped());
    }
    prevEnabled.current = enabled;
  }, [enabled, dispatch]);

  // Restore the open project's saved conversation when the project changes.
  useEffect(() => {
    if (!enabled) return;
    if (projectPath !== undefined && projectPath !== '') {
      dispatch(aiActions.loadConversation(projectPath));
    }
  }, [enabled, projectPath, dispatch]);

  // Learn whether the detached window is open (initial + on change), so the caller can show
  // the inline panel or a "opened in a separate window" placeholder.
  useEffect(() => {
    if (!enabled) return;
    void aiPreload.isAiWindowOpen().then(setDetachedOpen);
    const { cleanup } = aiPreload.onAiWindowState(({ open }) => setDetachedOpen(open));
    return cleanup;
  }, [enabled]);

  // Apply the detached window's actions against this (single) store. `sync` is its request
  // for the current state on mount — the mirror effect below answers it.
  useEffect(() => {
    if (!enabled) return;
    const { cleanup } = aiPreload.onAiRemoteCommand(command => {
      switch (command.type) {
        case 'send': {
          const pending = latest.current.aiState.recording;
          dispatch(
            aiActions.send({
              text: command.text,
              attachments: command.attachments,
              recordingLabel: pending === null ? undefined : recordingAttachmentLabel(pending),
            }),
          );
          break;
        }
        case 'stop':
          dispatch(aiActions.stop());
          break;
        case 'newChat':
          dispatch(aiActions.newChat());
          break;
        case 'setProvider':
          dispatch(aiActions.setProvider(command.provider));
          break;
        case 'revertTurn':
          dispatch(aiActions.revertTurn({ id: command.id, count: command.count }));
          break;
        case 'answerPrompt':
          dispatch(aiActions.answerPrompt({ id: command.id, answer: command.answer }));
          break;
        case 'fetchProviders':
          dispatch(aiActions.fetchProviders());
          break;
        case 'dismissBilling':
          dispatch(aiActions.dismissBilling());
          break;
        case 'switchSession':
          dispatch(aiActions.switchSession(command.id));
          break;
        case 'deleteSession':
          dispatch(aiActions.deleteSession(command.id));
          break;
        case 'clearSelection':
          latest.current.handlers.onClearSelection?.();
          break;
        case 'removeAssetMention':
          dispatch(aiActions.removeAssetMention(command.mention));
          break;
        case 'removeRecording':
          void dispatch(aiActions.discardRecording());
          break;
        case 'toggleRecording':
          latest.current.handlers.onToggleRecording?.();
          break;
        case 'cancelRecording':
          latest.current.handlers.onCancelRecording?.();
          break;
        case 'sendRecording':
          latest.current.handlers.onSendRecording?.();
          break;
        case 'consumeDraftPrompt':
          dispatch(aiActions.consumeDraftPrompt());
          break;
        case 'closeAssistant':
          void aiPreload.closeAiWindow();
          latest.current.handlers.onCloseAssistant?.();
          break;
        case 'shareDecision':
          dispatch(aiSharingActions.decide(command.granted));
          break;
        case 'shareNotNow':
          dispatch(aiSharingActions.notNow());
          break;
        case 'setConversationShared':
          dispatch(aiActions.setConversationShared(command.shared));
          break;
        case 'rateTurn':
          dispatch(aiActions.rateTurn({ id: command.id, rating: command.rating }));
          break;
        case 'sync':
          aiPreload.pushAiMirrorState(mirrorState(latest.current));
          break;
        default: {
          // Compile error if a new AiRemoteCommand variant is added without a case here.
          const _exhaustive: never = command;
          return _exhaustive;
        }
      }
    });
    return cleanup;
  }, [enabled, dispatch]);

  // Mirror the store's `ai` slice to the detached window while it's open — throttled, since
  // this fires on every streamed token and the payload is the whole transcript (P2-1). A
  // leading + trailing throttle keeps the detached window responsive without a push per token.
  const mirrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMirror = useRef(0);
  useEffect(() => {
    if (!enabled || !detachedOpen) return;
    const push = () => {
      lastMirror.current = Date.now();
      aiPreload.pushAiMirrorState(mirrorState(latest.current));
    };
    const elapsed = Date.now() - lastMirror.current;
    if (elapsed >= MIRROR_THROTTLE_MS) {
      push();
    } else if (mirrorTimer.current === null) {
      mirrorTimer.current = setTimeout(() => {
        mirrorTimer.current = null;
        push();
      }, MIRROR_THROTTLE_MS - elapsed);
    }
  }, [enabled, detachedOpen, aiState, projectTitle, sharing]);

  // Cancel a pending mirror push on unmount.
  useEffect(
    () => () => {
      if (mirrorTimer.current !== null) clearTimeout(mirrorTimer.current);
    },
    [],
  );

  // The detached window relies on this hook (the main window's engine) for its state and
  // to run its commands. Close it when the editor unmounts (navigating away) or the
  // assistant is turned off, so it can't linger disconnected.
  useEffect(() => {
    if (!enabled) return;
    return () => {
      void aiPreload.closeAiWindow();
    };
  }, [enabled]);

  const openDetached = useCallback(() => {
    void aiPreload.openAiWindow(locale);
  }, [locale]);

  const closeDetached = useCallback(() => {
    void aiPreload.closeAiWindow();
  }, []);

  return { detachedOpen, openDetached, closeDetached, sharing };
}
