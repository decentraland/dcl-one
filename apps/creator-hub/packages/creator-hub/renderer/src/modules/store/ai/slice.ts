import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

import { ai, aiSharing, recording as recordingPreload } from '#preload';
import type {
  AiAssetMention,
  AiAttachment,
  AiAttachmentMeta,
  AiEvent,
  AiPendingRecording,
  AiRecordingSession,
  AiProvider,
  AiRecorderState,
} from '/shared/types/ai';
import { assetMentionKey } from '/shared/types/ai';
import type { AiRevertResult } from '/shared/types/ipc';
import type { AppState } from '/@/modules/store';
// Types only: the slice itself is loaded on use (see `shareThisTurn`).
import type * as SharingSlice from '/@/modules/store/aiSharing/slice';

import { createAsyncThunk } from '/@/modules/store/thunk';
import {
  deleteSessionStorage,
  readBillingDismissed,
  readSessionIndex,
  readSessionMessages,
  writeBillingDismissed,
  writeSessionIndex,
  writeSessionMessages,
} from './persistence';
import type {
  AiMessage,
  AiPromptData,
  AiRating,
  AiSceneChat,
  AiSessionMeta,
  AiState,
  DraftPromptMode,
} from './types';

const initialState: AiState = {
  scenePath: '',
  aside: null,
  providers: [],
  provider: 'claude',
  providerPinned: false,
  model: 'default',
  messages: [],
  busy: false,
  detecting: false,
  selection: [],
  assetMentions: [],
  recording: null,
  unsentRecording: null,
  recorder: {
    status: 'idle',
    startedAt: null,
    stoppedAt: null,
    micLabel: '',
    tools: null,
    actionCount: 0,
    endedWith: null,
  },
  chatVisible: false,
  billingDismissed: false,
  sessions: [],
  currentSessionId: '',
  draftPrompt: null,
  draftNonce: 0,
};

// A session's title is its first user prompt (trimmed/clipped); empty until it has one, so
// a brand-new session renders as "New Chat". Exported for tests.
export function sessionTitle(messages: AiMessage[]): string {
  const firstUser = messages.find(m => m.role === 'user');
  const firstText = firstUser?.parts.find(p => p.kind === 'text');
  if (firstText === undefined || firstText.kind !== 'text') return '';
  const t = firstText.text.trim().replace(/\s+/g, ' ');
  return t.length > 48 ? `${t.slice(0, 48)}…` : t;
}

// The saved (non-empty) sessions from an in-memory list: everything but the current
// not-yet-used session (the only one with an empty title). Newest first is preserved.
function savedSessions(sessions: AiSessionMeta[]): AiSessionMeta[] {
  return sessions.filter(s => s.title !== '');
}

// Ask main which CLIs are installed/runnable. Cheap scan first, login-shell probe only
// if something's missing — that cost lives in main.
export const fetchProviders = createAsyncThunk('ai/fetchProviders', (_: void, { getState }) =>
  ai.detectProviders(getState().workspace.settings?.useApiKeyFromEnv ?? false),
);

export const recheckAfterTurn = createAsyncThunk(
  'ai/recheckAfterTurn',
  async (ok: boolean, { getState, dispatch }) => {
    const { providers, provider } = getState().ai;
    const needsLogin = providers.find(p => p.id === provider)?.needsLogin === true;
    if (!ok || needsLogin) await dispatch(fetchProviders());
  },
);

// Run one turn. Reads the selected provider/model and the open project's path from
// state; the assistant bubble is created when the `started` event arrives on the stream
// (the panel subscribes to it). The turn streams asynchronously — this resolves as soon
// as main has spawned the child.
export const send = createAsyncThunk<
  void,
  { text: string; attachments?: AiAttachment[]; recordingLabel?: string }
>('ai/send', async ({ text, attachments, recordingLabel }, { getState, dispatch }) => {
  const state = getState();
  const path = state.editor.project?.path;
  if (path === undefined || path === '')
    throw new Error('Open a scene before using the assistant.');
  const { provider, model, busy, aside, selection, assetMentions, recording } = state.ai;
  if (busy) return;
  const trimmed = text.trim();
  const files = attachments ?? [];
  if (trimmed === '' && files.length === 0 && recording === null) return;
  if (aside !== null) {
    // One turn at a time. The composer holds a message back meanwhile; this one left it just before.
    dispatch(actions.setDraftPrompt({ text: trimmed, mode: 'replace' }));
    return;
  }
  dispatch(actions.setBusy(true));
  if (await ai.isBusy()) {
    dispatch(actions.setDraftPrompt({ text: trimmed, mode: 'replace' }));
    return;
  }
  let sessionId = state.ai.currentSessionId;
  if (sessionId === '') {
    sessionId = crypto.randomUUID();
    dispatch(
      actions.setSessionState({
        scenePath: path,
        sessions: [{ id: sessionId, title: '', updatedAt: Date.now() }],
        currentSessionId: sessionId,
        messages: [],
      }),
    );
  }
  const timelines = await recordingTimelines(recording);
  // Another scene was opened meanwhile: the chat on screen is not the one it was written in.
  if (getState().ai.currentSessionId !== sessionId) return;
  const attachmentMeta: AiAttachmentMeta[] = files.map(f => ({ name: f.name, kind: f.kind }));
  if (recording && recordingLabel !== undefined) {
    attachmentMeta.unshift({ name: recordingLabel, kind: 'audio' });
  }
  dispatch(actions.pushUserMessage({ text: trimmed, attachments: attachmentMeta }));
  const messageId = getState().ai.messages.at(-1)?.id;
  const context = editorContext(selection, assetMentions, timelines);
  dispatch(actions.clearAssetMentions());
  dispatch(actions.setRecording(null));
  const apiKeyFromEnv = state.workspace.settings?.useApiKeyFromEnv ?? false;
  const shareWallet = await shareThisTurn(getState());
  const share = shareWallet
    ? {
        wallet: shareWallet,
        turnIndex: state.ai.messages.filter(m => m.role === 'user').length,
        selectedEntityCount: selection.length,
        mentionedAssetCount: assetMentions.length,
      }
    : undefined;
  try {
    const { stopped } = await ai.send(path, {
      provider,
      model,
      text: trimmed,
      context,
      attachments: files,
      apiKeyFromEnv,
      sessionId,
      share,
    });
    const { aside: waiting, currentSessionId: open } = getState().ai;
    // No event will end it: its chat is saved here, and no longer waits if it was put aside.
    if (stopped === true && [waiting?.currentSessionId, open].includes(sessionId)) {
      void dispatch(persistConversation(messageId));
    }
  } catch (error) {
    if (recording !== null && getState().ai.scenePath !== path) {
      // Its scene is not the one on screen: it waits for that one.
      dispatch(actions.setUnsentRecording({ scenePath: path, recording }));
    } else if (recording !== null) {
      const arrivedMeanwhile = getState().ai.recording?.sessions ?? [];
      dispatch(actions.setRecording(null));
      for (const one of [...recording.sessions, ...arrivedMeanwhile]) {
        dispatch(actions.addRecording(one));
      }
    }
    const chats = getState().ai;
    if (chats.aside?.currentSessionId === sessionId) {
      // Another scene was opened meanwhile: the failure goes to the chat the message is in.
      const turnId = `err-${crypto.randomUUID()}`;
      const message = error instanceof Error ? error.message : String(error);
      dispatch(actions.applyEvent({ kind: 'started', turnId, sessionId }));
      dispatch(actions.applyEvent({ kind: 'error', turnId, message }));
      dispatch(actions.applyEvent({ kind: 'done', turnId, ok: false }));
      void dispatch(persistConversation(turnId));
      return;
    }
    // Stopped before it started, and its chat closed since: nothing to report in the one on screen.
    if (chats.currentSessionId !== sessionId) return;
    if (trimmed !== '') dispatch(actions.setDraftPrompt({ text: trimmed, mode: 'append' }));
    throw error;
  }
});

/**
 * The timelines of the recordings going out with this message.
 *
 * @returns one block per session, or the single block main rebuilt for all of them inside the
 * context budget; concatenation is the fallback when main cannot answer.
 */
async function recordingTimelines(recording: AiPendingRecording | null): Promise<string[]> {
  const own = recording?.sessions.map(one => one.context) ?? [];
  if (own.length < 2) return own;
  try {
    const combined = await recordingPreload.combinedContext(
      recording?.sessions.map(one => one.dir) ?? [],
    );
    return typeof combined === 'string' && combined !== '' ? [combined] : own;
  } catch (error) {
    console.warn('[Recording] could not combine the timelines; sending each of them:', error);
    return own;
  }
}

// The wallet to share this turn for, or null. Loaded on use: the sharing slice imports the app
// config module, which initialises from the preload `env` when imported, and this slice's tests
// stub that preload. If it can't load, the turn is simply not shared.
async function shareThisTurn(state: AppState): Promise<string | null> {
  try {
    const { currentWallet, shouldShareTurn } = await import('/@/modules/store/aiSharing/slice');
    return shouldShareTurn(state) ? currentWallet() : null;
  } catch {
    return null;
  }
}

// One line naming what the user has selected, or undefined when nothing is. Kept terse —
// the assistant can call get_selection / scene_state for the full picture. Exported for tests.
export function selectionContext(selection: AiState['selection']): string | undefined {
  if (selection.length === 0) return undefined;
  const names = selection.map(s => `${s.name || 'Entity'} (id ${s.id})`).join(', ');
  return `[Editor context] The user currently has selected: ${names}. If they say "this" or "the selected entity", they mean ${selection.length === 1 ? 'that entity' : 'those entities'}.`;
}

// The lines naming the local assets the user mentioned (files, then built-in animations), or
// undefined when there are none. Exported for tests.
export function assetMentionsContext(assetMentions: AiState['assetMentions']): string | undefined {
  const paths = assetMentions.flatMap(m => ('path' in m ? [m.path] : []));
  const emotes = assetMentions.flatMap(m => ('builtInEmote' in m ? [m.builtInEmote] : []));
  const lines: string[] = [];
  if (paths.length > 0) {
    lines.push(
      `[Editor context] The user is referring to ${paths.length === 1 ? 'this scene asset file' : 'these scene asset files'}: ${paths.join(', ')}. If they say "this asset" or name one of them, they mean ${paths.length === 1 ? 'that file' : 'those files'}.`,
    );
  }
  if (emotes.length > 0) {
    lines.push(
      `[Editor context] The user is referring to the built-in avatar ${emotes.length === 1 ? 'animation' : 'animations'} ${emotes.map(e => `"${e}"`).join(', ')}. Every scene can already play ${emotes.length === 1 ? 'it' : 'them'} by name, with no file to add: triggerEmote({ predefinedEmote: '${emotes[0]}' }) from '~system/RestrictedActions'.`,
    );
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}

function editorContext(
  selection: AiState['selection'],
  assetMentions: AiState['assetMentions'],
  timelines: string[],
): string | undefined {
  const lines = [selectionContext(selection), assetMentionsContext(assetMentions)].filter(
    (line): line is string => line !== undefined,
  );
  const blocks = [lines.length > 0 ? lines.join('\n') : undefined, ...timelines].filter(
    (block): block is string => block !== undefined,
  );
  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}

export const discardRecording = createAsyncThunk(
  'ai/discardRecording',
  async (_: void, { getState, dispatch }) => {
    const pending = getState().ai.recording;
    if (pending === null) return;
    dispatch(actions.setRecording(null));
    for (const one of pending.sessions) {
      try {
        await recordingPreload.discard(one.dir);
      } catch (error) {
        console.warn('[Recording] could not delete the discarded recording:', error);
      }
    }
  },
);

// Kill the in-flight turn. Main ends it with a `done` event marked `cancelled`; `stopped` also
// finalizes the bubble here, so the UI settles even if that event is missed (the editor was
// left mid-turn).
export const stop = createAsyncThunk('ai/stop', async (_: void, { dispatch }) => {
  await ai.stop();
  dispatch(actions.stopped());
});

// The user answered an `ask_user` prompt: record it in the transcript and unblock the agent's
// waiting tool call (main resolves the pending MCP request, so the turn resumes).
export const answerPrompt = createAsyncThunk(
  'ai/answerPrompt',
  ({ id, answer }: { id: string; answer: string }, { dispatch }) => {
    dispatch(actions.resolvePrompt({ id, answer }));
    ai.answerPrompt(id, answer);
  },
);

// Start a fresh conversation, keeping the scene's past sessions in the history. Just a new
// in-memory session with an empty transcript — a fresh sessionId has no resume id in main,
// so the next turn starts a new CLI conversation on its own (no reset needed). The previous
// session stays saved; a not-yet-used one is dropped (only one empty session at a time).
export const newChat = createAsyncThunk('ai/newChat', (_: void, { getState, dispatch }) => {
  const id = crypto.randomUUID();
  const kept = savedSessions(getState().ai.sessions);
  dispatch(
    actions.setSessionState({
      sessions: [{ id, title: '', updatedAt: Date.now() }, ...kept],
      currentSessionId: id,
      messages: [],
    }),
  );
});

// Load a scene's saved sessions into the panel (called when the panel opens / the project
// changes). Restores the last-active session's transcript, or starts a fresh session if the
// scene has none. A running turn keeps its chat: see `openSceneChat`.
export const loadConversation = createAsyncThunk<void, string>(
  'ai/loadConversation',
  (path, { dispatch }) => {
    const { current, sessions } = readSessionIndex(path);
    if (sessions.length === 0) {
      const id = crypto.randomUUID();
      dispatch(
        actions.openSceneChat({
          scenePath: path,
          sessions: [{ id, title: '', updatedAt: Date.now() }],
          currentSessionId: id,
          messages: [],
        }),
      );
    } else {
      const activeId = sessions.some(s => s.id === current) ? current : sessions[0].id;
      dispatch(
        actions.openSceneChat({
          scenePath: path,
          sessions,
          currentSessionId: activeId,
          messages: readSessionMessages(path, activeId),
        }),
      );
    }
    dispatch(actions.setBillingDismissed(readBillingDismissed(path)));
  },
);

// Open a past session from the history: load its transcript and make the next turn resume
// its CLI thread. Drops the not-yet-used session (if any) — only one empty session at a time.
export const switchSession = createAsyncThunk<void, string>(
  'ai/switchSession',
  (id, { getState, dispatch }) => {
    const { ai: aiState, editor } = getState();
    if (aiState.busy || id === aiState.currentSessionId) return;
    const path = editor.project?.path;
    dispatch(
      actions.setSessionState({
        sessions: savedSessions(aiState.sessions),
        currentSessionId: id,
        messages: path !== undefined && path !== '' ? readSessionMessages(path, id) : [],
      }),
    );
  },
);

// Delete a session from the scene's history: its transcript, its meta, and its resume ids in
// main. If it was the active one, fall back to the newest remaining session (or a fresh one).
export const deleteSession = createAsyncThunk<void, string>(
  'ai/deleteSession',
  async (id, { getState, dispatch }) => {
    const { ai: aiState, editor } = getState();
    const path = editor.project?.path ?? '';
    let sessions = aiState.sessions.filter(s => s.id !== id);
    let currentSessionId = aiState.currentSessionId;
    if (currentSessionId !== id) {
      // The chat on screen stays as it is, with the turn that may be running in it.
      dispatch(actions.setSessions({ sessions, currentSessionId }));
    } else {
      sessions = savedSessions(sessions);
      let messages: AiMessage[] = [];
      if (sessions.length > 0) {
        currentSessionId = sessions[0].id;
        if (path !== '') messages = readSessionMessages(path, currentSessionId);
      } else {
        currentSessionId = crypto.randomUUID();
        sessions = [{ id: currentSessionId, title: '', updatedAt: Date.now() }];
      }
      dispatch(actions.setSessionState({ sessions, currentSessionId, messages }));
    }
    if (path === '') return;
    deleteSessionStorage(path, id);
    writeSessionIndex(path, { current: currentSessionId, sessions: savedSessions(sessions) });
    await ai.deleteSession(path, id);
  },
);

// The sharing chip's per-conversation switch. Saved with the scene's session index, so the
// choice holds when the conversation is reopened.
export const setConversationShared = createAsyncThunk<void, boolean>(
  'ai/setConversationShared',
  (shared, { getState, dispatch }) => {
    const { ai: aiState, editor } = getState();
    const current = aiState.currentSessionId;
    if (current === '') return;
    const sessions = aiState.sessions.map(s =>
      s.id === current ? { ...s, shareExcluded: shared ? undefined : true } : s,
    );
    dispatch(actions.setSessions({ sessions, currentSessionId: current }));
    const path = editor.project?.path;
    if (path !== undefined && path !== '') {
      writeSessionIndex(path, { current, sessions: savedSessions(sessions) });
    }
    // Main drops the conversation's queued turns and any turn still running in it.
    void aiSharing.setConversationShared(current, shared);
    // What it already shared goes too.
    const recordIds = aiState.messages.flatMap(m => (m.recordId !== undefined ? [m.recordId] : []));
    if (!shared && recordIds.length > 0) {
      void withSharingSlice(sharing =>
        dispatch(sharing.actions.eraseConversation({ conversationId: current, recordIds })),
      );
    }
  },
);

// A thumbs up or down (or `null`, neither) on a shared reply. Saved with the conversation, and
// sent to the sharing service; a reply that wasn't shared has nothing to rate.
export const rateTurn = createAsyncThunk<void, { id: string; rating: AiRating | null }>(
  'ai/rateTurn',
  ({ id, rating }, { getState, dispatch }) => {
    const msg = getState().ai.messages.find(m => m.id === id);
    if (msg?.role !== 'assistant' || msg.recordId === undefined) return;
    const recordId = msg.recordId;
    dispatch(actions.setRating({ id, rating }));
    void dispatch(persistConversation());
    void withSharingSlice(sharing => dispatch(sharing.actions.rateTurn({ recordId, rating })));
  },
);

// The sharing slice, loaded on use for the reason `shareThisTurn` gives.
async function withSharingSlice(use: (sharing: typeof SharingSlice) => unknown): Promise<void> {
  try {
    await use(await import('/@/modules/store/aiSharing/slice'));
  } catch {
    // Sharing is best-effort; the conversation carries on.
  }
}

// Dismiss the "runs on your own account" billing hint for the open scene (#1505), and
// remember it per-project so it stays gone across restarts.
export const dismissBilling = createAsyncThunk(
  'ai/dismissBilling',
  (_: void, { getState, dispatch }) => {
    const path = getState().editor.project?.path;
    if (path !== undefined && path !== '') writeBillingDismissed(path, true);
    dispatch(actions.setBillingDismissed(true));
  },
);

// Save the active session's transcript (called when a turn completes) so it survives a
// restart, and update the scene's index: title from the first prompt, moved to the front,
// capped history. Reflects the new title/order back into the store for the history picker.
// With the id of a turn that ended in the chat put aside, saves that chat instead.
export const persistConversation = createAsyncThunk<void, string | undefined>(
  'ai/persistConversation',
  (turnId, { getState, dispatch }) => {
    const { ai: aiState } = getState();
    const ended = aiState.aside?.messages.some(m => m.id === turnId) ? aiState.aside : null;
    const { scenePath, currentSessionId: current, messages, ...chat } = ended ?? aiState;
    if (scenePath === '' || current === '') return;
    writeSessionMessages(scenePath, current, messages);
    const existing = chat.sessions.find(s => s.id === current);
    const meta: AiSessionMeta = {
      id: current,
      title: existing?.title || sessionTitle(messages),
      updatedAt: Date.now(),
      ...(existing?.shareExcluded === true ? { shareExcluded: true } : {}),
    };
    const sessions = [meta, ...savedSessions(chat.sessions).filter(s => s.id !== current)];
    writeSessionIndex(scenePath, { current, sessions });
    if (ended !== null) dispatch(actions.dropAside());
    else dispatch(actions.setSessions({ sessions, currentSessionId: current }));
  },
);

// Revert the scene-graph changes an assistant turn made (undo its `mutations` steps).
// Mark reverted BEFORE awaiting: the detached window's mirror lags a hop, so a fast
// double-click can fire two reverts — the second would undo the user's own edits off the
// shared stack. Marking synchronously makes the second dispatch a no-op.
export const revertTurn = createAsyncThunk<
  void,
  { id: string; count: number },
  { rejectValue: AiRevertResult }
>('ai/revertTurn', async ({ id, count }, { getState, dispatch, rejectWithValue }) => {
  const msg = getState().ai.messages.find(m => m.id === id);
  if (msg === undefined || msg.reverted) return;
  dispatch(actions.markReverted(id));
  // Any other failure leaves it marked: some steps may have been undone, and a retry could
  // then undo the user's own edits.
  const result = await ai.revertTurn(count);
  if (result === 'blocked' || result === 'scene_closed') {
    // The turn's undo steps are no longer on top: an outside agent edited the scene since, or
    // the scene was closed. Nothing was undone (the snackbar says why).
    dispatch(actions.unmarkReverted(id));
    return rejectWithValue(result);
  }
});

const slice = createSlice({
  name: 'ai',
  initialState,
  reducers: {
    setProvider: (state, { payload }: PayloadAction<AiProvider>) => {
      // Pin even on a no-op re-pick: choosing the current provider is still an explicit
      // choice that should survive the next detection pass.
      state.providerPinned = true;
      if (payload === state.provider) return;
      state.provider = payload;
      const info = state.providers.find(p => p.id === payload);
      state.model = info?.defaultModel ?? 'default';
    },
    setModel: (state, { payload }: PayloadAction<string>) => {
      state.model = payload;
    },
    setBusy: (state, { payload }: PayloadAction<boolean>) => {
      state.busy = payload;
    },
    setSelection: (state, { payload }: PayloadAction<{ id: number; name: string }[]>) => {
      state.selection = payload;
    },
    setChatVisible: (state, { payload }: PayloadAction<boolean>) => {
      state.chatVisible = payload;
      if (!payload) state.assetMentions = [];
    },
    addAssetMention: (state, { payload }: PayloadAction<AiAssetMention>) => {
      const key = assetMentionKey(payload);
      if (!state.chatVisible || state.assetMentions.some(m => assetMentionKey(m) === key)) return;
      state.assetMentions.push(payload);
    },
    removeAssetMention: (state, { payload }: PayloadAction<AiAssetMention>) => {
      const key = assetMentionKey(payload);
      state.assetMentions = state.assetMentions.filter(m => assetMentionKey(m) !== key);
    },
    clearAssetMentions: state => {
      state.assetMentions = [];
    },
    setRecording: (state, { payload }: PayloadAction<AiPendingRecording | null>) => {
      state.recording = payload;
    },
    addRecording: (state, { payload }: PayloadAction<AiRecordingSession>) => {
      const sessions = [...(state.recording?.sessions ?? []), payload];
      state.recording = {
        sessions,
        durationMs: sessions.reduce((total, one) => total + one.durationMs, 0),
        actionCount: sessions.reduce((total, one) => total + one.actionCount, 0),
        ...(sessions.some(one => one.transcriptionError !== undefined) && {
          transcriptionError: sessions.find(one => one.transcriptionError !== undefined)
            ?.transcriptionError,
        }),
      };
    },
    setUnsentRecording: (state, { payload }: PayloadAction<AiState['unsentRecording']>) => {
      state.unsentRecording = payload;
    },
    setRecorderState: (state, { payload }: PayloadAction<AiRecorderState>) => {
      state.recorder = payload;
    },
    // Seed the composer from elsewhere in the editor (the Trigger Area "describe a reaction"
    // buttons, the Local Assets document buttons). Bumps a nonce so clicking the same button twice re-seeds. EditorPage opens the
    // panel on this; ChatView copies `text` into the composer and calls consumeDraftPrompt.
    setDraftPrompt: (
      state,
      { payload }: PayloadAction<{ text: string; mode: DraftPromptMode; send?: boolean }>,
    ) => {
      state.draftNonce += 1;
      state.draftPrompt = {
        text: payload.text,
        mode: payload.mode,
        nonce: state.draftNonce,
        ...(payload.send && { send: true }),
      };
    },
    consumeDraftPrompt: state => {
      state.draftPrompt = null;
    },
    setBillingDismissed: (state, { payload }: PayloadAction<boolean>) => {
      state.billingDismissed = payload;
    },
    pushUserMessage: (
      state,
      { payload }: PayloadAction<{ text: string; attachments?: AiAttachmentMeta[] }>,
    ) => {
      const msg: AiMessage = {
        // A UUID (not a module-level counter) so ids can't collide with the persisted
        // transcript after an HMR reload resets module state but the store survives.
        id: `u-${crypto.randomUUID()}`,
        role: 'user',
        parts: [{ kind: 'text', text: payload.text }],
        done: true,
        attachments:
          payload.attachments !== undefined && payload.attachments.length > 0
            ? payload.attachments
            : undefined,
      };
      state.messages.push(msg);
    },
    // Fold one streamed turn event into the transcript of its chat: the one on screen, or the
    // one put aside.
    applyEvent: (state, { payload }: PayloadAction<AiEvent>) => {
      const isTurn = (m: AiMessage) => m.id === payload.turnId;
      const find = () => state.messages.find(isTurn) ?? state.aside?.messages.find(isTurn);
      switch (payload.kind) {
        case 'started': {
          const aside = state.aside?.currentSessionId === payload.sessionId ? state.aside : null;
          // Stopped before it started, and its chat closed since: it is not the open chat's.
          if (aside === null && state.currentSessionId !== payload.sessionId) break;
          if (find() === undefined) {
            (aside ?? state).messages.push({
              id: payload.turnId,
              role: 'assistant',
              parts: [],
              done: false,
            });
          }
          if (aside === null) state.busy = true;
          break;
        }
        case 'text': {
          const msg = find();
          if (msg === undefined) break;
          if (msg.openBlock?.id !== payload.block) {
            if (payload.text === '') break;
            // A new block extends the trailing text run in place, but a tool chip / image / prompt
            // that arrived since starts a new text part after it — keeping the parts in true
            // chronological order (#1573).
            const last = msg.parts[msg.parts.length - 1];
            const start = last?.kind === 'text' ? last.text.length : 0;
            if (last?.kind !== 'text') msg.parts.push({ kind: 'text', text: '' });
            msg.openBlock = { id: payload.block, part: msg.parts.length - 1, start };
          }
          const { part, start } = msg.openBlock;
          const open = msg.parts[part];
          if (open?.kind !== 'text') break;
          open.text = open.text.slice(0, start) + payload.text;
          if (payload.text === '') {
            if (open.text === '') msg.parts.splice(part, 1);
            delete msg.openBlock;
          }
          break;
        }
        case 'tool': {
          const msg = find();
          if (msg !== undefined)
            msg.parts.push({ kind: 'tool', tool: payload.tool, detail: payload.detail });
          break;
        }
        case 'image': {
          const msg = find();
          if (msg !== undefined) msg.parts.push({ kind: 'image', dataUrl: payload.dataUrl });
          break;
        }
        case 'error': {
          const msg = find();
          if (msg !== undefined) msg.error = payload.message;
          break;
        }
        case 'done': {
          const msg = find();
          // A stopped turn was finalized by `stopped`; its `done` can arrive after the next turn
          // started (a shared turn's waits for its record), and must not end that one.
          const finalizedAlready = msg?.done === true;
          if (msg !== undefined) {
            msg.done = true;
            delete msg.openBlock;
            msg.mutations = payload.mutations;
            if (payload.cancelled === true) msg.cancelled = true;
            if (payload.recordId !== undefined) msg.recordId = payload.recordId;
          }
          if (!finalizedAlready) state.busy = state.messages.some(m => !m.done);
          break;
        }
        default: {
          // Compile error if a new AiEvent kind is added without a case here.
          const _exhaustive: never = payload;
          return _exhaustive;
        }
      }
    },
    setRating: (state, { payload }: PayloadAction<{ id: string; rating: AiRating | null }>) => {
      const msg = state.messages.find(m => m.id === payload.id);
      if (msg === undefined) return;
      if (payload.rating === null) delete msg.rating;
      else msg.rating = payload.rating;
    },
    // Finalize on an intentional stop. Main also sends `done` (cancelled), which may arrive
    // before or after this; both paths leave the same state.
    stopped: state => {
      state.busy = false;
      // A pending prompt can't be answered once the turn is dead (main already resolved its
      // tool call as dismissed) — mark it so the UI disables it instead of looking answerable.
      for (const msg of state.messages) {
        for (const part of msg.parts) {
          if (part.kind === 'prompt' && part.prompt.answer === undefined)
            part.prompt.dismissed = true;
        }
      }
      for (let i = state.messages.length - 1; i >= 0; i--) {
        const msg = state.messages[i];
        if (msg.role === 'assistant' && !msg.done) {
          msg.done = true;
          break;
        }
      }
    },
    // Show a scene's chat. The one it replaces is put aside while its turn runs, and comes back
    // as it is, instead of as it was saved, when its scene is opened again. One turn runs at a
    // time: `send` starts none while a chat is aside, so the one on screen has none of its own.
    openSceneChat: (state, { payload }: PayloadAction<AiSceneChat>) => {
      const { scenePath, sessions, currentSessionId, messages } = state;
      // Busy with nothing sent or streaming is a message that waits for a turn sent elsewhere.
      const last = messages.at(-1);
      const hasTurn = state.busy && (last?.role === 'user' || last?.done === false);
      const running =
        hasTurn && state.aside === null
          ? { scenePath, sessions, currentSessionId, messages }
          : state.aside;
      const isBack = running?.scenePath === payload.scenePath;
      Object.assign(state, isBack ? running : payload);
      state.aside = isBack ? null : running;
      state.busy = isBack;
      // The recording of a message that failed comes back with its scene, and stays out of another one.
      if (state.recording !== null && scenePath !== '' && scenePath !== payload.scenePath) {
        state.unsentRecording = { scenePath, recording: state.recording };
        state.recording = null;
      }
      if (state.unsentRecording?.scenePath === payload.scenePath) {
        state.recording = state.unsentRecording.recording;
        state.unsentRecording = null;
      }
    },
    dropAside: state => {
      state.aside = null;
    },
    // Replace the whole session view: the scene's session list, the active id and its
    // transcript (on new chat / switch / delete). Selection isn't restored — it's
    // re-polled live from the editor.
    setSessionState: (
      state,
      {
        payload,
      }: PayloadAction<{
        scenePath?: string;
        sessions: AiSessionMeta[];
        currentSessionId: string;
        messages: AiMessage[];
      }>,
    ) => {
      if (payload.scenePath !== undefined) state.scenePath = payload.scenePath;
      state.sessions = payload.sessions;
      state.currentSessionId = payload.currentSessionId;
      state.messages = payload.messages;
      state.busy = false;
    },
    // Update just the session list + active id (after a turn persists new title/order),
    // leaving the live transcript untouched.
    setSessions: (
      state,
      { payload }: PayloadAction<{ sessions: AiSessionMeta[]; currentSessionId: string }>,
    ) => {
      state.sessions = payload.sessions;
      state.currentSessionId = payload.currentSessionId;
    },
    markReverted: (state, { payload }: PayloadAction<string>) => {
      const msg = state.messages.find(m => m.id === payload);
      if (msg !== undefined) msg.reverted = true;
    },
    unmarkReverted: (state, { payload }: PayloadAction<string>) => {
      const msg = state.messages.find(m => m.id === payload);
      if (msg !== undefined) msg.reverted = false;
    },
    // An `ask_user` question arrived (over AI_ASK_REQUEST) — append it as the next part of the
    // in-flight turn so it renders inline, in order; anything the turn streams after the answer
    // then follows it chronologically (#1573). Falls back to its own message if no turn is live.
    pushPrompt: (state, { payload }: PayloadAction<AiPromptData>) => {
      let target: AiMessage | undefined;
      for (let i = state.messages.length - 1; i >= 0; i--) {
        const m = state.messages[i];
        if (m.role === 'assistant' && !m.done) {
          target = m;
          break;
        }
      }
      if (target !== undefined) {
        target.parts.push({ kind: 'prompt', prompt: payload });
      } else {
        state.messages.push({
          id: `prompt-${payload.id}`,
          role: 'assistant',
          parts: [{ kind: 'prompt', prompt: payload }],
          done: true,
        });
      }
    },
    // Main stopped waiting for a prompt (its timeout passed): mark it like a prompt of a stopped
    // turn, so the block is disabled instead of taking an answer nothing is waiting for.
    expirePrompt: (state, { payload }: PayloadAction<string>) => {
      for (const msg of [...state.messages, ...(state.aside?.messages ?? [])]) {
        const part = msg.parts.find(p => p.kind === 'prompt' && p.prompt.id === payload);
        if (part?.kind === 'prompt' && part.prompt.answer === undefined) {
          part.prompt.dismissed = true;
          return;
        }
      }
    },
    // The user answered a prompt: record it so the block shows the choice and the turn resumes.
    resolvePrompt: (state, { payload }: PayloadAction<{ id: string; answer: string }>) => {
      for (const msg of state.messages) {
        const part = msg.parts.find(p => p.kind === 'prompt' && p.prompt.id === payload.id);
        if (part?.kind === 'prompt') {
          part.prompt.answer = payload.answer;
          return;
        }
      }
    },
  },
  extraReducers: builder => {
    builder
      .addCase(fetchProviders.pending, state => {
        state.detecting = true;
      })
      .addCase(fetchProviders.fulfilled, (state, { payload }) => {
        state.detecting = false;
        state.providers = payload;
        // On the first (un-pinned) detection, land on an available provider so the panel
        // opens ready to use. Once the user has explicitly picked one, respect it — even if
        // it's not signed in yet — so they can sit on its sign-in screen without being bounced.
        if (!state.providerPinned) {
          const current = payload.find(p => p.id === state.provider);
          if (current === undefined || !current.available) {
            const firstAvailable = payload.find(p => p.available);
            if (firstAvailable !== undefined) {
              state.provider = firstAvailable.id;
              state.model = firstAvailable.defaultModel;
            }
          }
        }
      })
      .addCase(fetchProviders.rejected, state => {
        state.detecting = false;
      })
      // A send that main rejected (e.g. CLI vanished mid-session, or no scene open): drop
      // the optimistic busy flag and surface the error. If there's an in-progress assistant
      // bubble, attach it there; otherwise (rejected before/without one — last is a user
      // bubble, or none) push a bubble to carry it, so the error is never silently dropped.
      .addCase(send.rejected, (state, action) => {
        state.busy = false;
        const message = action.error.message ?? 'The assistant failed to start.';
        const last = state.messages[state.messages.length - 1];
        if (last !== undefined && last.role === 'assistant' && !last.done) {
          last.error = message;
          last.done = true;
        } else {
          state.messages.push({
            id: `err-${crypto.randomUUID()}`,
            role: 'assistant',
            parts: [],
            done: true,
            error: message,
          });
        }
      });
  },
});

export const actions = {
  ...slice.actions,
  fetchProviders,
  recheckAfterTurn,
  send,
  stop,
  discardRecording,
  answerPrompt,
  newChat,
  revertTurn,
  loadConversation,
  persistConversation,
  dismissBilling,
  setConversationShared,
  rateTurn,
  switchSession,
  deleteSession,
};
export const reducer = slice.reducer;
