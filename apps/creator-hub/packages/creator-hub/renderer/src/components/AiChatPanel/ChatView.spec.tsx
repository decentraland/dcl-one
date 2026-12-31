import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { flatten } from '/@/modules/store/translation/flatten';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';
import type { AiMessage } from '/@/modules/store/ai/types';

import { TestProviders } from '../../../tests/utils/TestProviders';
import { ai as aiPreload } from '#preload';

import { ChatView, type ChatViewProps } from './ChatView';

vi.mock('#preload', () => ({
  ai: {
    getPathForFile: vi.fn(),
    getMcpServerInfo: vi.fn(async () => ({ url: '', token: '' })),
    openProjectFile: vi.fn(async () => undefined),
  },
}));

const userMessage: AiMessage = {
  id: 'u-1',
  role: 'user',
  parts: [{ kind: 'text', text: 'add a door' }],
  done: true,
};

function chat(props: Partial<ChatViewProps>) {
  const noop = () => {};
  return (
    <TestProviders>
      <ChatView
        providers={[{ id: 'claude', label: 'Claude', available: true, managedSignIn: true }]}
        provider="claude"
        messages={[]}
        busy={false}
        detecting={false}
        selection={[]}
        assetMentions={[]}
        recording={null}
        onRemoveRecording={noop}
        billingDismissed
        sessions={[]}
        currentSessionId="s1"
        onSend={noop}
        onStop={noop}
        onNewChat={noop}
        onProviderChange={noop}
        onRevertTurn={noop}
        onAnswerPrompt={noop}
        onRecheck={noop}
        onDismissBilling={noop}
        onSwitchSession={noop}
        onDeleteSession={noop}
        onClearSelection={noop}
        onRemoveAssetMention={noop}
        onClose={noop}
        {...props}
      />
    </TestProviders>
  );
}

function renderChat(props: Partial<ChatViewProps>) {
  const result = render(chat(props));
  return { ...result, update: (next: Partial<ChatViewProps>) => result.rerender(chat(next)) };
}

describe('ChatView working indicator', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  describe('when a message was sent and the assistant has not started replying yet', () => {
    it('should show that the assistant is working', () => {
      renderChat({ busy: true, messages: [userMessage] });
      expect(screen.getByRole('status').textContent).toContain(en.editor.ai.thinking);
    });
  });

  describe('when the assistant has replied partway and is still working', () => {
    it('should keep showing that the assistant is working', () => {
      renderChat({
        busy: true,
        messages: [
          userMessage,
          {
            id: 't1',
            role: 'assistant',
            parts: [
              { kind: 'text', text: 'Placing the door now.' },
              { kind: 'tool', tool: 'place_smart_item', detail: '' },
            ],
            done: false,
          },
        ],
      });
      expect(screen.getByRole('status').textContent).toContain(en.editor.ai.thinking);
    });
  });

  describe('when the assistant is waiting for the user to answer its question', () => {
    it('should not claim the assistant is working', () => {
      renderChat({
        busy: true,
        messages: [
          userMessage,
          {
            id: 't1',
            role: 'assistant',
            parts: [
              {
                kind: 'prompt',
                prompt: {
                  id: 'q1',
                  question: 'Which door?',
                  options: [{ label: 'Wooden' }, { label: 'Metal' }],
                  multiSelect: false,
                  allowOther: false,
                },
              },
            ],
            done: false,
          },
        ],
      });
      expect(screen.queryByRole('status')).toBeNull();
    });
  });

  describe('when the turn has finished', () => {
    it('should not show the working indicator', () => {
      renderChat({
        busy: false,
        messages: [
          userMessage,
          { id: 't1', role: 'assistant', parts: [{ kind: 'text', text: 'Done.' }], done: true },
        ],
      });
      expect(screen.queryByRole('status')).toBeNull();
    });
  });
});

describe('ChatView transcript scrolling', () => {
  const HEIGHT = 1000;
  const reply = (text: string): AiMessage => ({
    id: 't1',
    role: 'assistant',
    parts: [{ kind: 'text', text }],
    done: false,
  });
  let view: ReturnType<typeof renderChat>;
  let transcript: HTMLElement;

  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  beforeEach(() => {
    view = renderChat({ busy: true, messages: [userMessage, reply('One')] });
    transcript = screen.getByText('One').closest<HTMLElement>('[class*="transcript"]')!;
    Object.defineProperty(transcript, 'scrollHeight', { value: HEIGHT, configurable: true });
    Object.defineProperty(transcript, 'clientHeight', { value: 200, configurable: true });
    view.update({ busy: true, messages: [userMessage, reply('One more')] });
  });

  afterEach(cleanup);

  it('should follow a reply as it is written', () => {
    view.update({ busy: true, messages: [userMessage, reply('One two')] });
    expect(transcript.scrollTop).toBe(HEIGHT);
  });

  describe('when the user scrolls up slowly', () => {
    const END = HEIGHT - 200;

    it('should stop following within a few pixels of the end', () => {
      transcript.scrollTop = END - 10;
      fireEvent.scroll(transcript);
      view.update({ busy: true, messages: [userMessage, reply('One two')] });
      expect(transcript.scrollTop).toBe(END - 10);
    });

    it('should stop following even if the reply grows before the scroll event', () => {
      transcript.scrollTop = END - 10;
      view.update({ busy: true, messages: [userMessage, reply('One two')] });
      expect(transcript.scrollTop).toBe(END - 10);
    });

    it('should follow again once they scroll back down to the end', () => {
      transcript.scrollTop = END - 100;
      fireEvent.scroll(transcript);
      transcript.scrollTop = END - 5;
      fireEvent.scroll(transcript);
      view.update({ busy: true, messages: [userMessage, reply('One two')] });
      expect(transcript.scrollTop).toBe(HEIGHT);
    });
  });

  describe('when the panel grows and moves the end up', () => {
    it('should keep following when the reply grows before the scroll event', () => {
      Object.defineProperty(transcript, 'clientHeight', { value: 300 });
      transcript.scrollTop = HEIGHT - 300;
      Object.defineProperty(transcript, 'scrollHeight', { value: HEIGHT + 20 });
      view.update({ busy: true, messages: [userMessage, reply('One two')] });
      expect(transcript.scrollTop).toBe(HEIGHT + 20);
    });

    it('should follow again when it brings a user who scrolled up a little to the end', () => {
      transcript.scrollTop = HEIGHT - 200 - 10;
      fireEvent.scroll(transcript);
      Object.defineProperty(transcript, 'clientHeight', { value: 300 });
      transcript.scrollTop = HEIGHT - 300;
      fireEvent.scroll(transcript);
      view.update({ busy: true, messages: [userMessage, reply('One two')] });
      expect(transcript.scrollTop).toBe(HEIGHT);
    });

    it('should keep following', () => {
      Object.defineProperty(transcript, 'clientHeight', { value: 300 });
      transcript.scrollTop = HEIGHT - 300;
      fireEvent.scroll(transcript);
      view.update({ busy: true, messages: [userMessage, reply('One two')] });
      expect(transcript.scrollTop).toBe(HEIGHT);
    });
  });

  describe('when the user scrolled up', () => {
    beforeEach(() => {
      transcript.scrollTop = 100;
      fireEvent.scroll(transcript);
    });

    it('should stay where they are reading', () => {
      view.update({ busy: true, messages: [userMessage, reply('One two')] });
      expect(transcript.scrollTop).toBe(100);
    });

    it('should go back to the end when they send another message', () => {
      view.update({
        busy: true,
        messages: [userMessage, reply('One'), { ...userMessage, id: 'u-2' }],
      });
      expect(transcript.scrollTop).toBe(HEIGHT);
    });

    describe('and the assistant asks a question', () => {
      const asking = (answer?: string): AiMessage => {
        const message = reply('One');
        const prompt = {
          id: 'q1',
          question: 'Which door?',
          options: [{ label: 'Wooden' }, { label: 'Metal' }],
          multiSelect: false,
          allowOther: false,
          answer,
        };
        return { ...message, parts: [...message.parts, { kind: 'prompt', prompt }] };
      };

      beforeEach(() => {
        view.update({ busy: true, messages: [userMessage, asking()] });
      });

      it('should go back to the end to show it', () => {
        expect(transcript.scrollTop).toBe(HEIGHT);
      });

      it('should stay where they are reading if they scroll up again', () => {
        transcript.scrollTop = 100;
        fireEvent.scroll(transcript);
        view.update({ busy: true, messages: [userMessage, asking('Wooden')] });
        expect(transcript.scrollTop).toBe(100);
      });
    });
  });
});

describe('ChatView asset mentions', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(() => {
    cleanup();
  });

  describe('when two assets are mentioned', () => {
    it('should show each asset by file name', () => {
      renderChat({
        assetMentions: [
          { path: 'assets/asset-packs/dance/Dance_emote.glb' },
          { path: 'assets/models/Throw.glb' },
        ],
      });
      expect(screen.getByText('Asset: Dance_emote.glb')).toBeTruthy();
      expect(screen.getByText('Asset: Throw.glb')).toBeTruthy();
    });

    it('should remove only the asset whose remove button is clicked', () => {
      const onRemoveAssetMention = vi.fn();
      renderChat({
        assetMentions: [
          { path: 'assets/asset-packs/dance/Dance_emote.glb' },
          { path: 'assets/models/Throw.glb' },
        ],
        onRemoveAssetMention,
      });
      fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]);
      expect(onRemoveAssetMention).toHaveBeenCalledWith({ path: 'assets/models/Throw.glb' });
    });
  });

  describe('when a built-in animation is mentioned', () => {
    it('should show it by its emote name', () => {
      renderChat({ assetMentions: [{ builtInEmote: 'wave' }] });
      expect(screen.getByText('Built-in animation: wave')).toBeTruthy();
    });
  });
});

describe('ChatView chat history menu', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(() => {
    cleanup();
  });

  describe('when a saved chat is deleted with the keyboard', () => {
    it('should delete that chat from its menu item and keep the focus in the menu', () => {
      const onDeleteSession = vi.fn();
      const now = Date.now();
      renderChat({
        sessions: [
          { id: 's1', title: 'Door', updatedAt: now },
          { id: 's2', title: 'Window', updatedAt: now },
        ],
        onDeleteSession,
      });
      fireEvent.click(screen.getByRole('button', { name: 'New Chat' }));
      const door = screen.getByRole('menuitem', { name: /Door/ });
      const window = screen.getByRole('menuitem', { name: /Window/ });

      expect(door.getAttribute('aria-keyshortcuts')).toBe('Delete');
      door.focus();
      fireEvent.keyDown(door, { key: 'Delete' });

      expect(onDeleteSession).toHaveBeenCalledExactlyOnceWith('s1');
      expect(document.activeElement).toBe(window);
    });
  });

  describe('when the creator shares conversations', () => {
    const note = /doesn't erase what you've shared/;
    const sessions = [{ id: 's1', title: 'Door', updatedAt: Date.now() }];

    it('should say that deleting a chat keeps what was shared', () => {
      renderChat({ sessions, sharing: { status: 'on', conversationExcluded: false } });
      fireEvent.click(screen.getByRole('button', { name: 'New Chat' }));

      expect(screen.getByText(note)).toBeTruthy();
    });

    it('should not mention sharing to a creator who does not share', () => {
      renderChat({ sessions, sharing: { status: 'hidden', conversationExcluded: false } });
      fireEvent.click(screen.getByRole('button', { name: 'New Chat' }));

      expect(screen.queryByText(note)).toBeNull();
    });
  });
});

describe('ChatView session recorder', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  describe('when a session recording is pending', () => {
    const recording = {
      sessions: [
        {
          dir: '/tmp/recordings/s1',
          durationMs: 42_000,
          actionCount: 18,
          context: '[Session recording] …',
        },
      ],
      durationMs: 42_000,
      actionCount: 18,
    };

    const twoRecordings = {
      sessions: [
        recording.sessions[0],
        {
          dir: '/tmp/recordings/s2',
          durationMs: 708_000,
          actionCount: 22,
          context: '[Session recording 2] …',
        },
      ],
      durationMs: 750_000,
      actionCount: 40,
    };

    it('should show it with its duration and action count', () => {
      renderChat({ recording });

      expect(screen.getByText('Session recording · 0:42 · 18 actions')).toBeTruthy();
    });

    it('should show one chip for every recording waiting to go out', () => {
      renderChat({ recording: twoRecordings });

      expect(screen.getByText('2 recordings · 12:30 · 40 actions')).toBeTruthy();
      expect(screen.getAllByTestId('ai-recording-chip')).toHaveLength(1);
    });

    it('should say when one of several carried no speech', () => {
      renderChat({ recording: { ...twoRecordings, transcriptionError: 'no speech found' } });

      expect(screen.getByText('2 recordings · 12:30 · 40 actions (no speech)')).toBeTruthy();
    });

    it('should say when it carried no speech', () => {
      renderChat({ recording: { ...recording, transcriptionError: 'no speech found' } });

      expect(screen.getByText('Session recording · 0:42 · 18 actions (no speech)')).toBeTruthy();
    });

    it('should discard it from the remove button', () => {
      const onRemoveRecording = vi.fn();
      renderChat({ recording, onRemoveRecording });

      fireEvent.click(screen.getByRole('button', { name: 'Discard recording' }));

      expect(onRemoveRecording).toHaveBeenCalled();
    });

    it('should let the user send it without typing anything', () => {
      const onSend = vi.fn();
      renderChat({ recording, onSend });

      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect(onSend).toHaveBeenCalledWith('', undefined);
    });
  });

  describe('when the panel offers the Record button', () => {
    const idle = {
      status: 'idle' as const,
      startedAt: null,
      stoppedAt: null,
      micLabel: '',
      tools: null,
      actionCount: 0,
      endedWith: null,
    };

    it('should show it beside Send and pass presses on', () => {
      const onToggleRecording = vi.fn();
      renderChat({ recorder: idle, onToggleRecording });

      const record = screen.getByRole('button', { name: 'Record voice & actions' });
      expect(
        record.compareDocumentPosition(screen.getByRole('button', { name: 'Send' })) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      fireEvent.click(record);

      expect(onToggleRecording).toHaveBeenCalled();
      expect(screen.queryByTestId('recording-bar')).toBeNull();
    });

    it('should not start a recording while no assistant is available', () => {
      renderChat({
        providers: [{ id: 'claude', label: 'Claude', available: false, managedSignIn: true }],
        recorder: idle,
        onToggleRecording: vi.fn(),
      });

      expect(
        (screen.getByRole('button', { name: 'Record voice & actions' }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });

    it('should wait with a spinner while the recording starts', () => {
      renderChat({ recorder: { ...idle, status: 'starting' }, onToggleRecording: vi.fn() });

      expect(
        (screen.getByRole('button', { name: 'Record voice & actions' }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      expect(screen.getByRole('progressbar', { name: 'Starting…' })).toBeTruthy();
    });

    describe('and a recording is running', () => {
      const recording = () => ({
        ...idle,
        status: 'recording' as const,
        startedAt: Date.now() - 42_000,
        actionCount: 7,
      });

      it('should put the recording bar in place of the text field', () => {
        renderChat({ recorder: recording(), onToggleRecording: vi.fn() });

        expect(screen.getByRole('group', { name: 'Recording' })).toBeTruthy();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Record voice & actions' })).toBeNull();
      });

      it('should put the keyboard on Stop when the recording has just started', () => {
        const { update } = renderChat({ recorder: idle, onToggleRecording: vi.fn() });

        update({ recorder: recording(), onToggleRecording: vi.fn() });

        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Stop recording' }));
      });

      it('should leave the keyboard alone when the panel opens mid-recording', () => {
        renderChat({ recorder: recording(), onToggleRecording: vi.fn() });

        expect(document.activeElement).not.toBe(
          screen.getByRole('button', { name: 'Stop recording' }),
        );
      });

      it('should keep what was typed for when the text field comes back', () => {
        const { update } = renderChat({ recorder: idle, onToggleRecording: vi.fn() });
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'make it blue' } });

        update({ recorder: recording(), onToggleRecording: vi.fn() });
        update({ recorder: idle, onToggleRecording: vi.fn() });

        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('make it blue');
      });

      it('should stop from the bar', () => {
        const onToggleRecording = vi.fn();
        renderChat({ recorder: recording(), onToggleRecording });

        fireEvent.click(screen.getByRole('button', { name: 'Stop recording' }));

        expect(onToggleRecording).toHaveBeenCalled();
      });

      it('should stop and send from the bar', () => {
        const onSendRecording = vi.fn();
        renderChat({ recorder: recording(), onToggleRecording: vi.fn(), onSendRecording });

        fireEvent.click(screen.getByRole('button', { name: 'Stop and send' }));

        expect(onSendRecording).toHaveBeenCalled();
      });

      it('should discard only after the user confirms', () => {
        const onCancelRecording = vi.fn();
        renderChat({ recorder: recording(), onToggleRecording: vi.fn(), onCancelRecording });

        fireEvent.click(screen.getByRole('button', { name: 'Discard recording' }));
        const dialog = screen.getByRole('dialog', { name: 'Discard this recording?' });
        expect(onCancelRecording).not.toHaveBeenCalled();

        fireEvent.click(within(dialog).getByRole('button', { name: 'Discard' }));
        expect(onCancelRecording).toHaveBeenCalledTimes(1);
      });

      it('should keep recording when the user backs out of the confirmation', () => {
        const onCancelRecording = vi.fn();
        renderChat({ recorder: recording(), onToggleRecording: vi.fn(), onCancelRecording });

        fireEvent.click(screen.getByRole('button', { name: 'Discard recording' }));
        fireEvent.click(screen.getByRole('button', { name: 'Keep recording' }));

        expect(onCancelRecording).not.toHaveBeenCalled();
        expect(screen.getByTestId('recording-bar')).toBeTruthy();
      });
    });

    describe('and the recording is being transcribed', () => {
      const stopping = (endedWith: 'stop' | 'send') => ({
        ...idle,
        status: 'stopping' as const,
        startedAt: Date.now() - 42_000,
        stoppedAt: Date.now(),
        endedWith,
      });

      it('should say so in place of the text field, with nothing to press', () => {
        renderChat({ recorder: stopping('stop'), onToggleRecording: vi.fn() });

        const bar = screen.getByTestId('recording-transcribing');
        expect(within(bar).getByRole('status').textContent).toBe('Transcribing…');
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(
          within(bar)
            .getAllByRole('button')
            .every(button => (button as HTMLButtonElement).disabled),
        ).toBe(true);
      });

      it('should spin where Stop was when the recording was stopped', () => {
        renderChat({ recorder: stopping('stop'), onToggleRecording: vi.fn() });

        const bar = screen.getByTestId('recording-transcribing');
        const spinner = within(bar).getByRole('progressbar');
        expect(
          spinner.compareDocumentPosition(within(bar).getByRole('button', { name: 'Send' })) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      });

      it('should spin where Send was when the recording was sent', () => {
        renderChat({ recorder: stopping('send'), onToggleRecording: vi.fn() });

        const bar = screen.getByTestId('recording-transcribing');
        const spinner = within(bar).getByRole('progressbar');
        expect(
          spinner.compareDocumentPosition(
            within(bar).getByRole('button', { name: 'Stop recording' }),
          ) & Node.DOCUMENT_POSITION_PRECEDING,
        ).toBeTruthy();
      });

      it('should show the speech model download on first use', () => {
        renderChat({
          recorder: {
            ...stopping('stop'),
            tools: { state: 'installing', message: '', percent: 42 },
          },
          onToggleRecording: vi.fn(),
        });

        expect(screen.getByRole('status').textContent).toBe('Downloading speech model… 42%');
      });
    });
  });

  describe('when the Record button is not wired', () => {
    it('should not show it', () => {
      renderChat({});

      expect(screen.queryByTestId('editor-record-button')).toBeNull();
    });
  });
});

describe('ChatView draft prompt', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  const composer = () => screen.getByRole('textbox') as HTMLTextAreaElement;
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

  describe('when a transcript arrives and the user had already typed', () => {
    it('should add it after what they wrote', () => {
      const { update } = renderChat({});
      fireEvent.change(composer(), { target: { value: 'make it blue' } });

      update({ draftPrompt: { text: 'and taller', nonce: 1, mode: 'append' } });

      expect(composer().value).toBe('make it blue and taller');
    });
  });

  describe('when a transcript arrives and the composer is empty', () => {
    it('should become the whole draft', () => {
      const { update } = renderChat({});

      update({ draftPrompt: { text: 'add a door', nonce: 1, mode: 'append' } });

      expect(composer().value).toBe('add a door');
    });

    it('should be consumed so it only lands once', () => {
      const onDraftConsumed = vi.fn();
      const { update } = renderChat({ onDraftConsumed });

      update({ draftPrompt: { text: 'add a door', nonce: 1, mode: 'append' }, onDraftConsumed });

      expect(onDraftConsumed).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the user is working outside the chat', () => {
    it('should leave the focus where it is', async () => {
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      const { update } = renderChat({});
      outside.focus();

      update({ draftPrompt: { text: 'add a door', nonce: 1, mode: 'append' } });
      await nextFrame();

      expect(document.activeElement).toBe(outside);
      outside.remove();
    });
  });

  describe('when the user is already in the chat', () => {
    it('should put them back in the composer', async () => {
      const { update } = renderChat({});
      composer().focus();

      update({ draftPrompt: { text: 'add a door', nonce: 1, mode: 'append' } });
      await nextFrame();

      expect(document.activeElement).toBe(composer());
    });
  });

  describe('when another part of the editor seeds a prompt', () => {
    it('should replace the draft and take the focus', async () => {
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      const { update } = renderChat({});
      fireEvent.change(composer(), { target: { value: 'typed' } });
      outside.focus();

      update({ draftPrompt: { text: 'describe a reaction', nonce: 1, mode: 'replace' } });
      await nextFrame();

      expect(composer().value).toBe('describe a reaction');
      expect(document.activeElement).toBe(composer());
      outside.remove();
    });
  });

  describe('when a transcribed recording arrives', () => {
    const pending = { sessions: [], durationMs: 4000, actionCount: 3 };

    it('should send it with what was typed before, once', () => {
      const onSend = vi.fn();
      const { update } = renderChat({ onSend });
      fireEvent.change(composer(), { target: { value: 'make it blue' } });

      update({
        onSend,
        recording: pending,
        draftPrompt: { text: 'and taller', nonce: 1, mode: 'append', send: true },
      });

      expect(onSend).toHaveBeenCalledExactlyOnceWith('make it blue and taller', undefined);
      expect(composer().value).toBe('');
    });

    it('should send the recording even when no speech was transcribed', () => {
      const onSend = vi.fn();
      const { update } = renderChat({ onSend });

      update({
        onSend,
        recording: pending,
        draftPrompt: { text: '', nonce: 1, mode: 'append', send: true },
      });

      expect(onSend).toHaveBeenCalledExactlyOnceWith('', undefined);
    });

    it('should wait for the running turn, with the transcript read-only meanwhile', () => {
      const onSend = vi.fn();
      const { update } = renderChat({ onSend, busy: true });

      update({
        onSend,
        busy: true,
        recording: pending,
        draftPrompt: { text: 'add a door', nonce: 1, mode: 'append', send: true },
      });
      expect(onSend).not.toHaveBeenCalled();
      expect(composer().value).toBe('add a door');
      expect(composer().disabled).toBe(true);

      update({ onSend, busy: false, recording: pending });

      expect(onSend).toHaveBeenCalledExactlyOnceWith('add a door', undefined);
    });

    it('should wait for a turn in another scene, keep the message and say why', () => {
      const onSend = vi.fn();
      const { update } = renderChat({ onSend, busyElsewhere: true, recording: pending });

      fireEvent.change(composer(), { target: { value: 'add a door' } });
      fireEvent.keyDown(composer(), { key: 'Enter' });

      expect(onSend).not.toHaveBeenCalled();
      expect(composer().value).toBe('add a door');
      expect(screen.getByRole('status').textContent).toContain(en.editor.ai.busy_elsewhere);
      expect(screen.queryByRole('button', { name: en.editor.ai.stop })).toBeNull();
      expect(screen.getByRole('button', { name: en.editor.ai.send })).toHaveProperty(
        'disabled',
        true,
      );

      update({ onSend, recording: pending });
      fireEvent.keyDown(composer(), { key: 'Enter' });

      expect(onSend).toHaveBeenCalledExactlyOnceWith('add a door', undefined);
    });
  });

  describe('when React double-invokes the effect', () => {
    it('should apply the transcript once', () => {
      render(
        <StrictMode>
          {chat({ draftPrompt: { text: 'add a door', nonce: 1, mode: 'append' } })}
        </StrictMode>,
      );

      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('add a door');
    });
  });
});

describe('ChatView retry after a failed send', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  const failedTurn: AiMessage[] = [
    { id: 'u-1', role: 'user', parts: [{ kind: 'text', text: 'make it blue' }], done: true },
    { id: 't-1', role: 'assistant', parts: [], done: true, error: 'The agent vanished.' },
  ];

  describe('when the failed prompt was put back in the composer', () => {
    it('should send it once and leave the composer empty', () => {
      const onSend = vi.fn();
      const { update } = renderChat({ messages: failedTurn, onSend });
      update({
        messages: failedTurn,
        onSend,
        draftPrompt: { text: 'make it blue', nonce: 1, mode: 'append' },
      });
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('make it blue');

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect(onSend).toHaveBeenCalledExactlyOnceWith('make it blue');
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    });
  });

  describe('when a turn is running, here or in another scene', () => {
    it.each([{ busy: true }, { busyElsewhere: true }])('should not send it (%o)', running => {
      const onSend = vi.fn();
      renderChat({ messages: failedTurn, onSend, ...running });

      const retry = screen.getByRole('button', { name: 'Retry' });
      fireEvent.click(retry);

      expect(retry).toHaveProperty('disabled', true);
      expect(onSend).not.toHaveBeenCalled();
    });
  });

  describe('when the creator typed something else after the failure', () => {
    it('should keep what they typed', () => {
      const onSend = vi.fn();
      renderChat({ messages: failedTurn, onSend });
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'something else' } });

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('something else');
    });
  });
});

describe('ChatView quick actions', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  const quickActions = en.editor.ai.quick_actions;

  describe('when the creator presses a quick action', () => {
    it('should write its prompt in the composer without sending it', () => {
      const onSend = vi.fn();
      renderChat({ onSend });

      fireEvent.click(screen.getByRole('button', { name: quickActions.plan_game.label }));

      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
        quickActions.plan_game.prompt,
      );
      expect(onSend).not.toHaveBeenCalled();
    });
  });

  describe('when the creator had already typed something', () => {
    it('should replace it with the prompt', () => {
      renderChat({});
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a heist on a train' } });

      fireEvent.click(screen.getByRole('button', { name: quickActions.social_posts.label }));

      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
        quickActions.social_posts.prompt,
      );
    });
  });

  describe('when the creator presses a second quick action', () => {
    it('should leave only the second prompt', () => {
      renderChat({});
      fireEvent.click(screen.getByRole('button', { name: quickActions.plan_game.label }));

      fireEvent.click(screen.getByRole('button', { name: quickActions.social_posts.label }));

      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
        quickActions.social_posts.prompt,
      );
    });
  });

  describe('when entities and assets are attached', () => {
    it('should keep them', () => {
      renderChat({
        selection: [{ id: 512, name: 'Train' }],
        assetMentions: [{ path: 'assets/models/Throw.glb' }],
      });

      fireEvent.click(screen.getByRole('button', { name: quickActions.plan_game.label }));

      expect(screen.getByText('Selection: Train')).toBeTruthy();
      expect(screen.getByText('Asset: Throw.glb')).toBeTruthy();
    });
  });

  describe('when the Local Assets panel asks for a quick action', () => {
    it('should write its prompt as the button does, replacing what was typed', () => {
      const onDraftConsumed = vi.fn();
      const { update } = renderChat({ onDraftConsumed });
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a heist on a train' } });

      update({
        draftPrompt: { text: quickActions.plan_game.prompt, nonce: 1, mode: 'quick_action' },
        onDraftConsumed,
      });

      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
        quickActions.plan_game.prompt,
      );
      expect(onDraftConsumed).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the conversation already has messages', () => {
    it('should not offer the quick actions', () => {
      renderChat({ messages: [userMessage] });

      expect(screen.queryByRole('group', { name: quickActions.title })).toBeNull();
    });
  });

  describe('when the assistant is working', () => {
    it('should not offer the quick actions', () => {
      renderChat({ busy: true });

      expect(screen.queryByRole('group', { name: quickActions.title })).toBeNull();
    });
  });

  describe('when the assistant is not set up', () => {
    it('should not offer the quick actions', () => {
      renderChat({
        providers: [{ id: 'claude', label: 'Claude', available: false, managedSignIn: true }],
      });

      expect(screen.queryByRole('group', { name: quickActions.title })).toBeNull();
    });
  });
});

describe('ChatView reply links', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(() => {
    cleanup();
    vi.mocked(aiPreload.openProjectFile).mockClear();
  });

  const reply = (text: string): AiMessage[] => [
    userMessage,
    { id: 't1', role: 'assistant', parts: [{ kind: 'text', text }], done: true },
  ];

  describe('when a reply links a file of the scene', () => {
    it('should ask main to open it', () => {
      renderChat({ messages: reply('Saved to [design/gdd.md](design/gdd.md).') });

      fireEvent.click(screen.getByRole('link', { name: 'design/gdd.md' }));

      expect(aiPreload.openProjectFile).toHaveBeenCalledExactlyOnceWith('design/gdd.md');
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe("when main can't open the linked file", () => {
    it('should say so next to the link', async () => {
      vi.mocked(aiPreload.openProjectFile).mockRejectedValueOnce(new Error('Refused'));
      renderChat({ messages: reply('Saved to [design/missing.md](design/missing.md).') });

      fireEvent.click(screen.getByRole('link', { name: 'design/missing.md' }));

      expect((await screen.findByRole('alert')).textContent).toBe(
        "Couldn't open this file. It may not be in the scene.",
      );
    });
  });

  describe('when a reply links a web page', () => {
    it('should leave it to the browser', () => {
      renderChat({ messages: reply('See [the docs](https://docs.decentraland.org/creator).') });

      const link = screen.getByRole('link', { name: 'the docs' });
      fireEvent.click(link);

      expect(link.getAttribute('target')).toBe('_blank');
      expect(aiPreload.openProjectFile).not.toHaveBeenCalled();
    });
  });
});

describe('ChatView header tooltips', () => {
  const TIP = { width: 160, height: 26 };
  const BUTTON = 18;

  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  // The test DOM has no layout: put every trigger at the window's right edge, as in the docked panel.
  beforeEach(() => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      return this.getAttribute('role') === 'tooltip'
        ? new DOMRect(0, 0, TIP.width, TIP.height)
        : new DOMRect(window.innerWidth - 10 - BUTTON, 9, BUTTON, BUTTON);
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([
    { button: en.editor.ai.pop_out, detached: false },
    { button: en.editor.ai.close, detached: false },
    { button: en.editor.ai.close, detached: true },
  ])(
    'should keep the "$button" tooltip inside the window (detached: $detached)',
    ({ button, detached }) => {
      renderChat({ detached, onPopOut: () => {} });

      fireEvent.mouseEnter(screen.getByRole('button', { name: button }).parentElement!);

      const tip = screen.getByRole('tooltip');
      expect(tip.textContent).toBe(button);
      expect(tip.style.transform).toBe('none');
      expect(parseFloat(tip.style.left) + TIP.width).toBeLessThanOrEqual(window.innerWidth);
    },
  );
});
