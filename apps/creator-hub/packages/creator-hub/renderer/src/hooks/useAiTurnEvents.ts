import { useEffect } from 'react';

import { ai } from '#preload';
import { useDispatch } from '#store';
import { actions as aiActions } from '/@/modules/store/ai';

/**
 * Folds the assistant's turns into the store and saves the chat when one ends. Mounted once,
 * app-wide: leaving the editor doesn't stop a turn, so its events must find their chat with no
 * editor open too.
 */
export function useAiTurnEvents() {
  const dispatch = useDispatch();

  useEffect(() => {
    const stream = ai.subscribeAiStream(event => {
      dispatch(aiActions.applyEvent(event));
      if (event.kind === 'done') {
        dispatch(aiActions.persistConversation(event.turnId));
        // A stop isn't a failure: don't re-detect providers for it.
        void dispatch(aiActions.recheckAfterTurn(event.ok || event.cancelled === true));
      }
    });
    // Interactive `ask_user` prompts arrive on their own channel (they block an MCP tool call,
    // not a stream token) — fold each into the transcript.
    const ask = ai.onAskRequest(req => dispatch(aiActions.pushPrompt(req)));
    // Main gave up waiting on a prompt: close it so it can't take an answer that goes nowhere.
    const expired = ai.onAskExpired(({ id }) => dispatch(aiActions.expirePrompt(id)));
    return () => {
      stream.cleanup();
      ask.cleanup();
      expired.cleanup();
    };
  }, [dispatch]);
}

export function AiTurnEvents() {
  useAiTurnEvents();
  return null;
}
