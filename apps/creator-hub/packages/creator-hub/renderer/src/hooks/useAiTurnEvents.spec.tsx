import { Provider } from 'react-redux';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AiEvent, AiMirrorState, AiPart } from '/shared/types/ai';
import type { AiAskExpired, AiAskRequest } from '/shared/types/ipc';

import { ai } from '#preload';
import { AuthContext } from '../contexts/AuthContext';
import { actions } from '../modules/store/ai';
import { readSessionIndex, readSessionMessages } from '../modules/store/ai/persistence';
import { createTestStore } from '../../tests/utils/testStore';
import { useAiSession } from './useAiSession';
import { AiTurnEvents } from './useAiTurnEvents';

const A = '/scenes/a';
const B = '/scenes/b';
const C = '/scenes/c';

const TURN = 't-1';

const RECORDING = {
  dir: '/recordings/1',
  context: '[Session recording] 00:04.0  SAID: "here"',
  durationMs: 4000,
  actionCount: 1,
};

const text = (parts: AiPart[]) => parts.flatMap(p => (p.kind === 'text' ? [p.text] : []));

function Editor({ scene }: { scene: string }) {
  useAiSession(true, scene);
  return null;
}

// The app as far as the assistant sees it: main's channels, and an editor that opens scenes.
function setup({ detached = false, turnRunning = false } = {}) {
  const channels = {
    stream: new Set<(e: AiEvent) => void>(),
    ask: new Set<(r: AiAskRequest) => void>(),
    expired: new Set<(e: AiAskExpired) => void>(),
  };
  const on = <T,>(listeners: Set<(value: T) => void>) => {
    return (cb: (value: T) => void) => {
      listeners.add(cb);
      return { cleanup: () => listeners.delete(cb) };
    };
  };
  let sent = '';
  let refuse: (error: Error) => void = () => {};
  let settle: (answer: { turnId: string; stopped?: true }) => void = () => {};
  let running = turnRunning;
  vi.mocked(ai.subscribeAiStream).mockImplementation(on(channels.stream) as never);
  vi.mocked(ai.onAskRequest).mockImplementation(on(channels.ask) as never);
  vi.mocked(ai.onAskExpired).mockImplementation(on(channels.expired) as never);
  vi.mocked(ai.onAiWindowState).mockReturnValue({ cleanup: () => {} });
  vi.mocked(ai.onAiRemoteCommand).mockReturnValue({ cleanup: () => {} });
  vi.mocked(ai.isAiWindowOpen).mockResolvedValue(detached);
  vi.mocked(ai.detectProviders).mockResolvedValue([]);
  vi.mocked(ai.isBusy).mockImplementation(async () => running);
  vi.mocked(ai.send).mockImplementation((_path, { sessionId }) => {
    sent = sessionId ?? '';
    return new Promise((resolve, reject) => {
      settle = resolve;
      refuse = reject;
    });
  });

  const store = createTestStore();
  const view = (scene: string | null) => (
    <Provider store={store}>
      <AuthContext.Provider value={{ isSignedIn: false } as never}>
        <AiTurnEvents />
        {scene !== null && <Editor scene={scene} />}
      </AuthContext.Provider>
    </Provider>
  );
  const { rerender } = render(view(null));
  const emit = <T,>(listeners: Set<(value: T) => void>, value: T) =>
    act(() => listeners.forEach(cb => cb(value)));

  return {
    store,
    chat: () => store.getState().ai,
    open: (scene: string) => {
      act(() => {
        store.dispatch({
          type: 'workspace/runProject/fulfilled',
          payload: { path: scene, title: scene },
        });
      });
      rerender(view(scene));
    },
    leave: () => rerender(view(null)),
    send: async (message: string) => {
      const before = vi.mocked(ai.send).mock.calls.length;
      act(() => void store.dispatch(actions.send({ text: message })));
      await waitFor(() => expect(ai.send).toHaveBeenCalledTimes(before + 1));
    },
    start: (turnId = TURN) => {
      running = true;
      emit(channels.stream, { kind: 'started', turnId, sessionId: sent });
    },
    say: (reply: string, turnId = TURN) =>
      emit(channels.stream, { kind: 'text', turnId, block: 1, text: reply }),
    finish: (mutations = 0, turnId = TURN) => {
      running = false;
      emit(channels.stream, { kind: 'done', turnId, ok: true, mutations });
    },
    refuse: (message: string) => act(async () => refuse(new Error(message))),
    stopBeforeStart: () => act(async () => settle({ turnId: TURN, stopped: true })),
    ask: (id: string) =>
      emit(channels.ask, {
        id,
        question: 'Red or blue?',
        options: [],
        multiSelect: false,
        allowOther: true,
      }),
    expire: (id: string) => emit(channels.expired, { id }),
  };
}

type App = ReturnType<typeof setup>;

const saved = (scene: string) => {
  const { current, sessions } = readSessionIndex(scene);
  return {
    titles: sessions.map(s => s.title),
    messages: readSessionMessages(scene, current).map(m => text(m.parts).join('')),
  };
};
const shown = (app: App) => app.chat().messages.map(m => text(m.parts).join(''));

// One finished turn in `scene`, so it has a chat of its own.
async function chatIn(app: App, scene: string, message: string) {
  app.open(scene);
  await app.send(message);
  app.start(`t-${message}`);
  app.say(`${message}, done`, `t-${message}`);
  app.finish(0, `t-${message}`);
  app.leave();
}

beforeEach(() => {
  localStorage.clear();
});

describe('when another scene is opened while a turn runs', () => {
  let app: App;

  beforeEach(async () => {
    app = setup();
    await chatIn(app, B, 'a fence');
    await chatIn(app, A, 'a door');
    app.open(A);
    await app.send('a window');
    app.start();
    app.say('Looking');
    app.leave();
    app.open(B);
  });

  it('should show the chat of the scene that is open', () => {
    expect(shown(app)).toEqual(['a fence', 'a fence, done']);
    expect(app.chat().sessions.map(s => s.title)).toEqual(['a fence']);
    expect(app.chat().busy).toBe(false);
  });

  it('should keep the turn out of that chat while it goes on', () => {
    app.say('Looking around');

    expect(shown(app)).toEqual(['a fence', 'a fence, done']);
    expect(app.chat().busy).toBe(false);
  });

  it('should save the turn in the chat of its own scene when it ends', () => {
    app.say('Added a window');
    app.finish(2);

    expect(saved(A)).toEqual({
      titles: ['a door'],
      messages: ['a door', 'a door, done', 'a window', 'Added a window'],
    });
    expect(saved(B)).toEqual({ titles: ['a fence'], messages: ['a fence', 'a fence, done'] });
    expect(shown(app)).toEqual(['a fence', 'a fence, done']);
  });

  it('should show the turn, still running, when its scene is opened again', () => {
    app.leave();
    app.open(A);

    expect(shown(app)).toEqual(['a door', 'a door, done', 'a window', 'Looking']);
    expect(app.chat().busy).toBe(true);

    app.say('Added a window');
    app.finish();

    expect(shown(app).at(-1)).toBe('Added a window');
    expect(app.chat().busy).toBe(false);
  });

  it('should send no message of the open scene until the turn ends', async () => {
    vi.mocked(ai.send).mockClear();
    await act(async () => void (await app.store.dispatch(actions.send({ text: 'a gate' }))));

    expect(ai.send).not.toHaveBeenCalled();
    expect(app.chat().draftPrompt).toMatchObject({ text: 'a gate' });
    expect(app.chat().busy).toBe(false);

    app.finish();
    await app.send('a gate');

    expect(shown(app)).toEqual(['a fence', 'a fence, done', 'a gate']);
  });
});

describe('when the scene is left and opened again while its turn runs', () => {
  it('should show the turn as it goes on', async () => {
    const app = setup();
    app.open(A);
    await app.send('a window');
    app.start();
    app.leave();
    app.say('Looking');
    app.open(A);
    await act(async () => {});

    expect(shown(app)).toEqual(['a window', 'Looking']);
    expect(app.chat().busy).toBe(true);
  });
});

describe('when two more scenes are opened while a turn runs', () => {
  it('should keep the chat of the turn, and not the one in between, until it ends', async () => {
    const app = setup();
    await chatIn(app, B, 'a fence');
    app.open(A);
    await app.send('a window');
    app.start();
    app.leave();
    app.open(B);
    app.leave();
    app.open(C);

    expect(shown(app)).toEqual([]);

    app.say('Added a window');
    app.finish();

    expect(saved(A).messages).toEqual(['a window', 'Added a window']);
    expect(saved(B).messages).toEqual(['a fence', 'a fence, done']);
    expect(shown(app)).toEqual([]);
  });
});

describe('when a message waits for a turn the reloaded window knows nothing about', () => {
  it('should not wait any more once that turn ended with another scene open', async () => {
    const app = setup({ turnRunning: true });
    app.open(A);
    await act(async () => void (await app.store.dispatch(actions.send({ text: 'a gate' }))));
    expect(app.chat().busy).toBe(true);
    app.leave();
    app.open(B);
    app.finish(0, 't-before-reload');
    app.leave();
    app.open(A);

    await waitFor(() => expect(app.chat().busy).toBe(false));
  });
});

describe('when another scene is opened before the turn has started', () => {
  let app: App;

  beforeEach(async () => {
    app = setup();
    app.open(A);
    await app.send('a window');
    app.leave();
    app.open(B);
  });

  it('should start it in the chat it was sent from', () => {
    app.start();
    app.say('Added a window');
    app.finish();

    expect(shown(app)).toEqual([]);
    expect(app.chat().busy).toBe(false);
    expect(saved(A).messages).toEqual(['a window', 'Added a window']);
  });

  it('should report there, and not in the open scene, that it could not start', async () => {
    await app.refuse('CLI not found');

    expect(shown(app)).toEqual([]);
    expect(app.chat().draftPrompt).toBeNull();
    const [message, failure] = readSessionMessages(A, readSessionIndex(A).current);
    expect(text(message.parts)).toEqual(['a window']);
    expect(failure.error).toBe('CLI not found');
  });

  it('should keep its chat when a message is written in the open scene', async () => {
    await act(async () => void (await app.store.dispatch(actions.send({ text: 'a gate' }))));
    app.leave();
    app.open(A);

    expect(shown(app)).toEqual(['a window']);
    expect(app.chat().busy).toBe(true);
  });
});

describe('when a message with a recording could not be sent after its scene was left', () => {
  let app: App;

  beforeEach(async () => {
    app = setup();
    app.open(A);
    act(() => void app.store.dispatch(actions.addRecording(RECORDING)));
    await app.send('a window');
    app.leave();
  });

  it('should give the recording back in its own scene, and not in the open one', async () => {
    app.open(B);
    await app.refuse('CLI not found');

    expect(app.chat().recording).toBeNull();

    app.leave();
    app.open(A);

    expect(app.chat().recording?.sessions).toEqual([RECORDING]);
  });

  it('should keep it out of the next scene when it failed with none open', async () => {
    await app.refuse('CLI not found');
    app.open(B);

    expect(app.chat().recording).toBeNull();

    app.leave();
    app.open(A);

    expect(app.chat().recording?.sessions).toEqual([RECORDING]);
  });
});

describe('when an older chat is deleted while a turn runs in the open one', () => {
  it('should leave the open chat busy, with its turn going on', async () => {
    const app = setup();
    await chatIn(app, A, 'a door');
    app.open(A);
    const [older] = app.chat().sessions;
    act(() => void app.store.dispatch(actions.newChat()));
    await app.send('a window');
    app.start();

    await act(async () => void (await app.store.dispatch(actions.deleteSession(older.id))));

    expect(app.chat().busy).toBe(true);

    app.say('Added a window');
    app.finish();

    expect(shown(app)).toEqual(['a window', 'Added a window']);
    expect(saved(A)).toEqual({ titles: ['a window'], messages: ['a window', 'Added a window'] });
  });
});

describe('when a message is stopped while main still prepares it', () => {
  let app: App;

  beforeEach(async () => {
    app = setup();
    app.open(A);
    await app.send('a window');
  });

  it('should save it in its chat', async () => {
    act(() => void app.store.dispatch(actions.stopped()));
    await app.stopBeforeStart();

    expect(app.chat().busy).toBe(false);
    expect(saved(A).messages).toEqual(['a window']);
  });

  it('should let the open scene send again when its chat was put aside', async () => {
    app.leave();
    app.open(B);
    await app.stopBeforeStart();

    expect(app.chat().aside).toBeNull();
    expect(saved(A).messages).toEqual(['a window']);
    expect(shown(app)).toEqual([]);
  });

  it('should leave the open chat alone when its own is not there any more', async () => {
    act(() => void app.store.dispatch(actions.stopped()));
    app.leave();
    app.open(B);
    await app.stopBeforeStart();

    expect(saved(B).messages).toEqual([]);
  });
});

describe('when a turn is stopped before it started and another scene is opened', () => {
  let app: App;

  beforeEach(async () => {
    app = setup();
    app.open(A);
    await app.send('a window');
    act(() => void app.store.dispatch(actions.stopped()));
    app.leave();
    app.open(B);
  });

  it('should not show it in the open scene if it starts', () => {
    app.start();
    app.say('Added a window');
    app.finish();

    expect(shown(app)).toEqual([]);
    expect(app.chat().busy).toBe(false);
  });

  it('should not report there that it could not start', async () => {
    await app.refuse('CLI not found');

    expect(app.chat().messages).toEqual([]);
    expect(app.chat().draftPrompt).toBeNull();
  });
});

describe('when a turn ends with no scene open', () => {
  let app: App;

  beforeEach(async () => {
    app = setup();
    app.open(A);
    await app.send('a window');
    app.start();
    app.leave();
    app.say('Added a window');
    app.finish(3);
    app.open(A);
  });

  it('should have the message and the reply in the chat when the scene is opened again', () => {
    expect(shown(app)).toEqual(['a window', 'Added a window']);
    expect(app.chat().sessions.map(s => s.title)).toEqual(['a window']);
    expect(app.chat().busy).toBe(false);
  });

  it('should still offer to undo what it changed', () => {
    expect(app.chat().messages.at(-1)).toMatchObject({ done: true, mutations: 3 });
  });
});

describe('when the scene is left with a question of the assistant open', () => {
  let app: App;
  const question = () =>
    app
      .chat()
      .messages.flatMap(m => m.parts)
      .find(p => p.kind === 'prompt')?.prompt;

  beforeEach(async () => {
    app = setup();
    app.open(A);
    await app.send('a window');
    app.start();
    app.ask('q-1');
    app.leave();
    app.open(B);
  });

  it('should show it again, to be answered, when the scene is opened again', () => {
    expect(question()).toBeUndefined();

    app.leave();
    app.open(A);

    expect(question()).toMatchObject({ id: 'q-1' });
    expect(question()?.dismissed).toBeUndefined();
  });

  it('should close it if its time ran out meanwhile', () => {
    app.expire('q-1');
    app.leave();
    app.open(A);

    expect(question()).toMatchObject({ id: 'q-1', dismissed: true });
  });
});

describe('when the detached window mirrors a scene while the turn of another one runs', () => {
  it('should get the chat of the open scene only', async () => {
    const app = setup({ detached: true });
    await chatIn(app, B, 'a fence');
    app.open(A);
    await app.send('a window');
    app.start();
    app.leave();
    vi.mocked(ai.pushAiMirrorState).mockClear();

    app.open(B);

    await waitFor(() => expect(ai.pushAiMirrorState).toHaveBeenCalled());
    const mirror = vi.mocked(ai.pushAiMirrorState).mock.lastCall?.[0] as AiMirrorState;
    expect(mirror.messages.map(m => text(m.parts).join(''))).toEqual(['a fence', 'a fence, done']);
    expect(mirror).not.toHaveProperty('aside');
    expect(mirror.busyElsewhere).toBe(true);
  });
});
