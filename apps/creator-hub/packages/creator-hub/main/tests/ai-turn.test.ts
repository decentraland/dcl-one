import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userId: null as string | null,
  settings: {} as Record<string, unknown>,
  userData: '',
  crossSpawn: vi.fn(),
  treeKill: vi.fn(),
  ensureSceneMcpServer: vi.fn(),
  setSceneMcpProject: vi.fn(),
  startSceneTurn: vi.fn(),
  ensureSkillsLinked: vi.fn(async (): Promise<string | null> => null),
  listAssistantTools: vi.fn(async (): Promise<{ name: string }[]> => []),
}));

vi.mock('cross-spawn', () => ({ default: Object.assign(mocks.crossSpawn, { sync: vi.fn() }) }));
vi.mock('../src/modules/process-tree', () => ({ killProcessTree: mocks.treeKill }));
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('../src/modules/analytics', () => ({
  track: vi.fn(),
  getProjectId: vi.fn(async () => 'test-project-id'),
  getUserId: () => mocks.userId,
}));
vi.mock('../src/modules/config', () => ({
  getConfigStorage: async () => ({ get: async () => mocks.settings }),
}));
vi.mock('../src/modules/node-runtime', () => ({
  resolveNodeRuntime: () => ({ binDir: '/bundle/bin' }),
  getChildEnv: () => ({ PATH: '/bundle/bin' }),
}));
vi.mock('../src/modules/electron', () => ({
  getUserDataPath: () => mocks.userData || os.tmpdir(),
  getAppVersion: async () => '9.9.9-test',
}));
vi.mock('../src/modules/skills', () => ({
  ensureSkillsLinked: mocks.ensureSkillsLinked,
  SKILL_DENYLIST: new Set(),
}));
vi.mock('../src/modules/scene-mcp', () => ({
  clearPendingAsks: vi.fn(),
  ensureSceneMcpServer: mocks.ensureSceneMcpServer,
  getTurnMutations: () => 0,
  listAssistantTools: mocks.listAssistantTools,
  setSceneMcpProject: mocks.setSceneMcpProject,
  startSceneTurn: mocks.startSceneTurn,
  writeSceneMcpConfigFile: vi.fn(),
}));

import log from 'electron-log/main';
import type { AiEvent, AiSendParams } from '/shared/types/ai';
import { AI_SHARING_CONSENT_VERSION, type AiTurnRecord } from '/shared/types/ai-sharing';
import { DCL_SYSTEM_PROMPT } from '../src/modules/ai-prompt';
import { hashTools, sha256 } from '../src/modules/ai-sharing/hashes';
import { track } from '../src/modules/analytics';
import { setConversationShared, setSignedInWallet } from '../src/modules/ai-sharing';
import { aiBusy, aiSend, aiStop } from '../src/modules/ai';
import { LIVE_TEXT_BATCH_MS } from '../src/modules/ai-live-text';

type FakeChild = EventEmitter & {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { end: () => void };
  kill: ReturnType<typeof vi.fn>;
};

function fakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  child.kill = vi.fn();
  return child;
}

const send = (projectDir: string, onEvent: (e: AiEvent) => void = () => {}) =>
  aiSend({ provider: 'claude', text: 'hi', sessionId: 's1' }, projectDir, onEvent);

const writeLines = (child: FakeChild, ...lines: object[]) =>
  child.stdout.emit('data', Buffer.from(lines.map(l => `${JSON.stringify(l)}\n`).join('')));

const exitAndClose = (child: FakeChild, code: number | null, signal: string | null = null) => {
  child.emit('exit', code, signal);
  child.emit('close', code, signal);
};

const assistantText = (text: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text }] },
});

describe('when running AI turns', () => {
  let projectDir: string;
  let binDir: string;
  let originalPath: string | undefined;
  let child: FakeChild;
  let killSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    mocks.ensureSceneMcpServer.mockRejectedValue(new Error('no MCP in tests'));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-turn-project-'));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-turn-bin-'));
    const name = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    fs.writeFileSync(path.join(binDir, name), '', { mode: 0o755 });
    originalPath = process.env.PATH;
    process.env.PATH = binDir;
    child = fakeChild(4242);
    mocks.crossSpawn.mockReturnValue(child);
  });

  afterEach(() => {
    aiStop();
    killSpy.mockRestore();
    process.env.PATH = originalPath;
    vi.clearAllMocks();
  });

  describe('and a turn is still running', () => {
    let events: AiEvent[];

    beforeEach(async () => {
      events = [];
      await send(projectDir, e => events.push(e));
    });

    it('should name the chat it was sent from when it starts', () => {
      expect(events[0]).toMatchObject({ kind: 'started', sessionId: 's1' });
    });

    it('should refuse a second message instead of starting another CLI', async () => {
      await expect(send(projectDir)).rejects.toThrow(/still working/);
      expect(mocks.crossSpawn).toHaveBeenCalledTimes(1);
      expect(aiBusy()).toBe(true);
    });

    describe('and the CLI exits', () => {
      beforeEach(() => {
        exitAndClose(child, 0);
      });

      it('should accept the next message', async () => {
        mocks.crossSpawn.mockReturnValue(fakeChild(4243));
        await expect(send(projectDir)).resolves.toEqual({ turnId: expect.any(String) });
      });

      it('should log that the turn ended, with its exit code', () => {
        expect(log.info).toHaveBeenCalledWith(
          expect.stringMatching(/turn t-[0-9a-f-]+ exited code=0/),
        );
      });
    });
  });

  describe('and Claude writes its final result but keeps running a background task', () => {
    let events: AiEvent[];

    beforeEach(async () => {
      events = [];
      await send(projectDir, e => events.push(e));
      vi.useFakeTimers();
      writeLines(child, assistantText('STARTED'), {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'cli-1',
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should not end the turn while the CLI may still be exiting on its own', () => {
      expect(aiBusy()).toBe(true);
      expect(killSpy).not.toHaveBeenCalled();
    });

    describe('and the CLI is still running after the grace period', () => {
      beforeEach(() => {
        vi.advanceTimersByTime(10_000);
        exitAndClose(child, null, 'SIGKILL');
      });

      it('should kill the CLI process tree', () => {
        expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGKILL');
      });

      it('should end the turn as a successful reply, not an interruption', () => {
        expect(aiBusy()).toBe(false);
        expect(events).toContainEqual(expect.objectContaining({ kind: 'done', ok: true }));
        expect(events).not.toContainEqual(expect.objectContaining({ kind: 'error' }));
      });
    });
  });

  describe('and Claude sends its reply in pieces', () => {
    let events: AiEvent[];
    const piece = (text: string, parent: string | null = null) => ({
      type: 'stream_event',
      parent_tool_use_id: parent,
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    });
    const start = {
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start' },
    };
    const texts = () => events.filter(e => e.kind === 'text');

    beforeEach(async () => {
      vi.useFakeTimers();
      events = [];
      await send(projectDir, e => events.push(e));
      writeLines(child, start, piece('Hel'), piece('lo'));
    });

    afterEach(() => {
      exitAndClose(child, 0);
      vi.useRealTimers();
    });

    it('should show them in one batch before the block is complete', () => {
      expect(texts()).toEqual([]);
      vi.advanceTimersByTime(LIVE_TEXT_BATCH_MS);
      expect(texts()).toMatchObject([{ text: 'Hello' }]);
    });

    it('should send the whole block under the same id when it completes', () => {
      vi.advanceTimersByTime(LIVE_TEXT_BATCH_MS);
      writeLines(child, assistantText('Hello there'));
      expect(texts()).toMatchObject([
        { block: 0, text: 'Hello' },
        { block: 0, text: 'Hello there' },
      ]);
    });

    it('should show the text before a tool that follows it', () => {
      writeLines(child, assistantText('Hello'), {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] },
      });
      expect(events.map(e => e.kind)).toEqual(['started', 'text', 'tool']);
    });

    it('should replace the text of a reply that was started over', () => {
      writeLines(child, start, piece('Hi'), assistantText('Hi'));
      expect(texts()).toMatchObject([{ block: 0, text: 'Hi' }]);
    });

    it('should replace text already shown of a reply that was started over', () => {
      vi.advanceTimersByTime(LIVE_TEXT_BATCH_MS);
      writeLines(child, start, piece('Hi'), assistantText('Hi'));
      expect(texts()).toMatchObject([
        { block: 0, text: 'Hello' },
        { block: 0, text: 'Hi' },
      ]);
    });

    it('should leave out the pieces a subagent writes', () => {
      writeLines(child, piece('inner', 'toolu_1'), assistantText('Hello'));
      expect(texts()).toMatchObject([{ text: 'Hello' }]);
    });

    describe('and a subagent writes while a block is open', () => {
      const fromSubagent = (...content: object[]) => ({
        type: 'assistant',
        parent_tool_use_id: 'toolu_1',
        message: { content },
      });
      const shown = () =>
        events.flatMap(e =>
          e.kind === 'text' ? [e.text] : e.kind === 'tool' ? [`[${e.tool}]`] : [],
        );

      beforeEach(() => {
        vi.advanceTimersByTime(LIVE_TEXT_BATCH_MS);
        writeLines(
          child,
          fromSubagent(
            { type: 'tool_use', name: 'Read', input: {} },
            { type: 'text', text: 'inner' },
          ),
          piece(' there'),
        );
      });

      it('should show its output after the block, which stays whole', () => {
        writeLines(child, assistantText('Hello there'));
        expect(shown()).toEqual(['Hello', 'Hello there', '[Read]', 'inner']);
      });

      it('should still show its output when the turn ends before the block does', () => {
        aiStop();
        expect(shown()).toEqual(['Hello', 'Hello there', '[Read]', 'inner']);
      });
    });

    it('should drop an unfinished block when a retry starts with a tool', () => {
      vi.advanceTimersByTime(LIVE_TEXT_BATCH_MS);
      writeLines(child, {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] },
      });
      expect(events.slice(1)).toMatchObject([
        { kind: 'text', text: 'Hello' },
        { kind: 'text', block: 0, text: '' },
        { kind: 'tool', tool: 'Read' },
      ]);
    });

    it('should show what was written so far when the user stops the turn', () => {
      aiStop();
      expect(events.map(e => e.kind)).toEqual(['started', 'text', 'done']);
    });
  });

  describe('and the app restarts between two turns', () => {
    let firstId: string;
    let secondId: string;

    const launchAndSend = async (pid: number) => {
      vi.resetModules();
      const launched = await import('../src/modules/ai');
      const spawned = fakeChild(pid);
      mocks.crossSpawn.mockReturnValue(spawned);
      const { turnId } = await launched.aiSend(
        { provider: 'claude', text: 'hi', sessionId: 's1' },
        projectDir,
        () => {},
      );
      exitAndClose(spawned, 0);
      return turnId;
    };

    beforeEach(async () => {
      firstId = await launchAndSend(4244);
      secondId = await launchAndSend(4245);
    });

    it('should not reuse a turn id that a saved transcript may already hold', () => {
      expect(secondId).not.toBe(firstId);
    });
  });

  describe('and the user stops a turn on Windows', () => {
    let platform: PropertyDescriptor | undefined;

    beforeEach(async () => {
      await send(projectDir);
      platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });
    });

    afterEach(() => {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    });

    describe('and taskkill succeeds', () => {
      beforeEach(() => {
        mocks.treeKill.mockImplementationOnce(
          (_pid: number, _signal: string, done: (e: Error | null) => void) => done(null),
        );
        aiStop();
      });

      it('should kill the whole process tree, not just the cmd.exe wrapper', () => {
        expect(mocks.treeKill).toHaveBeenCalledWith(4242, 'SIGKILL', expect.any(Function));
        expect(child.kill).not.toHaveBeenCalled();
      });
    });

    describe('and taskkill fails', () => {
      beforeEach(() => {
        mocks.treeKill.mockImplementationOnce(
          (_pid: number, _signal: string, done: (e?: Error) => void) =>
            done(new Error('Access is denied.')),
        );
        aiStop();
      });

      it('should fall back to killing the CLI it spawned', () => {
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      });

      it('should log why the tree could not be killed', () => {
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Access is denied.'));
      });
    });
  });

  describe('and a message for another scene arrives while a turn runs', () => {
    let otherDir: string;

    beforeEach(async () => {
      mocks.ensureSceneMcpServer.mockResolvedValue({ url: 'http://127.0.0.1:1/mcp', token: 'x' });
      otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-turn-other-'));
      await send(projectDir);
      await send(otherDir).catch(() => {});
    });

    it("should keep the scene tools with the running turn's scene", () => {
      expect(mocks.startSceneTurn.mock.calls).toEqual([[projectDir]]);
    });

    it('should leave it to the editor to say which scene is open', () => {
      expect(mocks.setSceneMcpProject).not.toHaveBeenCalled();
    });
  });

  describe('and the CLI exits before its last output has been read', () => {
    let events: AiEvent[];

    beforeEach(async () => {
      events = [];
      await send(projectDir, e => events.push(e));
      child.emit('exit', 0, null);
      writeLines(child, assistantText('Done!'));
    });

    it('should still be waiting for the output', () => {
      expect(aiBusy()).toBe(true);
    });

    describe('and the output closes', () => {
      beforeEach(() => {
        child.emit('close', 0, null);
      });

      it('should end the turn with the late reply instead of reporting a silent turn', () => {
        expect(events).toContainEqual(expect.objectContaining({ kind: 'text', text: 'Done!' }));
        expect(events).toContainEqual(expect.objectContaining({ kind: 'done', ok: true }));
        expect(events).not.toContainEqual(expect.objectContaining({ kind: 'error' }));
      });
    });
  });

  describe('and a background task keeps the output open after the CLI exits', () => {
    let events: AiEvent[];

    beforeEach(async () => {
      events = [];
      await send(projectDir, e => events.push(e));
      vi.useFakeTimers();
      writeLines(child, assistantText('Started the server.'));
      child.emit('exit', 0, null);
      vi.advanceTimersByTime(5_000);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should end the turn anyway', () => {
      expect(aiBusy()).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ kind: 'done', ok: true }));
    });
  });

  describe('and Claude reports a failed result but keeps running', () => {
    let events: AiEvent[];

    beforeEach(async () => {
      events = [];
      await send(projectDir, e => events.push(e));
      vi.useFakeTimers();
      writeLines(child, assistantText('Reached the turn limit.'), {
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        session_id: 'cli-1',
      });
      vi.advanceTimersByTime(10_000);
      exitAndClose(child, null, 'SIGKILL');
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should end the turn as a failure', () => {
      expect(events).toContainEqual(expect.objectContaining({ kind: 'done', ok: false }));
    });
  });

  describe('and the user stops a turn', () => {
    let events: AiEvent[];

    beforeEach(async () => {
      events = [];
      await send(projectDir, e => events.push(e));
      aiStop();
    });

    it('should end it with a cancelled done event', () => {
      expect(events).toContainEqual(
        expect.objectContaining({ kind: 'done', ok: false, cancelled: true }),
      );
    });

    it('should report it to analytics as cancelled', async () => {
      await vi.waitFor(() =>
        expect(track).toHaveBeenCalledWith(
          'AI Turn Completed',
          expect.objectContaining({ ok: false, cancelled: true }),
        ),
      );
    });

    it('should not end the turn a second time when the CLI then exits', () => {
      exitAndClose(child, null, 'SIGKILL');

      expect(events.filter(e => e.kind === 'done')).toHaveLength(1);
    });
  });

  describe('and the user stops a message that is still being prepared', () => {
    let events: AiEvent[];
    let answer: unknown;

    beforeEach(async () => {
      events = [];
      let ready: () => void = () => {};
      mocks.ensureSkillsLinked.mockReturnValueOnce(new Promise<void>(r => (ready = r)));
      const sending = send(projectDir, e => events.push(e));
      aiStop();
      ready();
      answer = await sending;
    });

    it('should not start it', () => {
      expect(mocks.crossSpawn).not.toHaveBeenCalled();
      expect(aiBusy()).toBe(false);
      expect(events).toEqual([]);
    });

    it('should tell the caller, since no event will', () => {
      expect(answer).toMatchObject({ stopped: true });
    });

    it('should start the next message', async () => {
      await send(projectDir);

      expect(mocks.crossSpawn).toHaveBeenCalledTimes(1);
    });
  });

  describe('and the CLI reports its model and token usage', () => {
    beforeEach(async () => {
      await send(projectDir);
      writeLines(
        child,
        { type: 'system', subtype: 'init', model: 'claude-sonnet-example', session_id: 'cli-1' },
        assistantText('Done.'),
        { type: 'result', usage: { input_tokens: 10, output_tokens: 3 }, session_id: 'cli-1' },
      );
      exitAndClose(child, 0);
    });

    it('should pass them to analytics', async () => {
      await vi.waitFor(() =>
        expect(track).toHaveBeenCalledWith(
          'AI Turn Completed',
          expect.objectContaining({
            actual_model: 'claude-sonnet-example',
            input_tokens: 10,
            output_tokens: 3,
            cancelled: false,
          }),
        ),
      );
    });
  });

  describe('and sharing is involved', () => {
    const ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';
    const grant = { consent: 'granted', version: AI_SHARING_CONSENT_VERSION, decidedAt: 'x' };
    const settle = () => new Promise(r => setTimeout(r, 0));
    const shared: AiSendParams = {
      provider: 'claude',
      text: 'add a door, key sk-ant-api03-exampleexampleexample00',
      sessionId: 's1',
      share: { wallet: ADDRESS, turnIndex: 0, selectedEntityCount: 1, mentionedAssetCount: 0 },
    };
    const outboxDir = () => path.join(mocks.userData, 'ai-sharing', 'outbox');
    const queued = (): AiTurnRecord[] =>
      fs.existsSync(outboxDir())
        ? fs
            .readdirSync(outboxDir())
            .filter(f => f.endsWith('.json'))
            .map(f => JSON.parse(fs.readFileSync(path.join(outboxDir(), f), 'utf8')))
        : [];
    const runTurn = async (params: AiSendParams) => {
      await aiSend(params, projectDir, () => {});
      writeLines(child, assistantText('Added it.'));
      exitAndClose(child, 0);
      await new Promise(r => setTimeout(r, 0));
    };

    // One folder for the whole block: main resolves the outbox path once and keeps it.
    beforeAll(() => {
      mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sharing-userdata-'));
    });

    afterAll(() => {
      fs.rmSync(mocks.userData, { recursive: true, force: true });
      mocks.userData = '';
    });

    beforeEach(() => {
      setSignedInWallet(ADDRESS);
      mocks.settings = { aiDataSharing: { [ADDRESS]: grant } };
    });

    afterEach(() => {
      fs.rmSync(outboxDir(), { recursive: true, force: true });
      setSignedInWallet(null);
      mocks.settings = {};
    });

    it('should queue one redacted record when the user consented and is signed in', async () => {
      await runTurn(shared);

      const records = queued();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        address: ADDRESS,
        outcome: 'ok',
        prompt: { text: 'add a door, key <api_key>' },
        response: { text: 'Added it.' },
        app: { version: '9.9.9-test' },
      });
    });

    it('should record nothing when the renderer did not ask to share', async () => {
      await runTurn({ ...shared, share: undefined });

      expect(queued()).toEqual([]);
    });

    it('should name the conversation by the chat it was sent from', async () => {
      await runTurn(shared);

      expect(queued()[0].conversationId).toBe('s1');
    });

    it.each([
      ['no chat id', undefined],
      ['an empty chat id', ''],
    ])('should record nothing for a turn sent with %s', async (_, sessionId) => {
      await runTurn({ ...shared, sessionId });

      expect(queued()).toEqual([]);
    });

    it('should record nothing without saved consent, even if the renderer asks', async () => {
      mocks.settings = {};
      await runTurn(shared);

      expect(queued()).toEqual([]);
    });

    it('should record nothing for consent given to an older version of the text', async () => {
      mocks.settings = {
        aiDataSharing: { [ADDRESS]: { ...grant, version: AI_SHARING_CONSENT_VERSION - 1 } },
      };
      await runTurn(shared);

      expect(queued()).toEqual([]);
    });

    it('should record nothing for a wallet that never agreed, though another did here', async () => {
      const other = '0x000000000000000000000000000000000000beef';
      setSignedInWallet(other);
      await runTurn({ ...shared, share: { ...shared.share!, wallet: other } });

      expect(queued()).toEqual([]);
    });

    it('should record nothing when the creator withdraws while the turn runs', async () => {
      await aiSend(shared, projectDir, () => {});
      mocks.settings = { aiDataSharing: { [ADDRESS]: { ...grant, consent: 'denied' } } };
      writeLines(child, assistantText('Added it.'));
      exitAndClose(child, 0);
      await settle();

      expect(queued()).toEqual([]);
    });

    it('should record nothing when the wallet changes while the turn runs', async () => {
      await aiSend(shared, projectDir, () => {});
      setSignedInWallet('0x000000000000000000000000000000000000beef');
      writeLines(child, assistantText('Added it.'));
      exitAndClose(child, 0);
      await settle();

      expect(queued()).toEqual([]);
    });

    it('should record nothing when the conversation is excluded while the turn runs', async () => {
      await aiSend(shared, projectDir, () => {});
      setConversationShared('s1', false);
      writeLines(child, assistantText('Added it.'));
      exitAndClose(child, 0);
      await settle();
      setConversationShared('s1', true);

      expect(queued()).toEqual([]);
    });

    it('should record nothing when the renderer asks for a wallet that is not signed in', async () => {
      setSignedInWallet('0x000000000000000000000000000000000000beef');
      await runTurn(shared);

      expect(queued()).toEqual([]);
    });

    it('should record nothing when signed out', async () => {
      setSignedInWallet(null);
      await runTurn(shared);

      expect(queued()).toEqual([]);
    });

    it('should name the skills commit linked for the turn and the tools it had', async () => {
      const commit = '0123456789abcdef0123456789abcdef01234567';
      mocks.ensureSkillsLinked.mockResolvedValueOnce(commit);
      mocks.ensureSceneMcpServer.mockResolvedValueOnce({
        url: 'http://127.0.0.1:1/mcp',
        token: 'x',
      });
      mocks.listAssistantTools.mockResolvedValue([{ name: 'scene_state' }]);
      await runTurn(shared);

      expect(queued()[0].assistant).toEqual({
        systemPromptHash: sha256(DCL_SYSTEM_PROMPT),
        skillsCommit: commit,
        toolsHash: hashTools([{ name: 'scene_state' }]),
      });
    });

    it('should hash an empty tool list for a turn that ran without the scene tools', async () => {
      await runTurn(shared);

      expect(queued()[0].assistant).toEqual({
        systemPromptHash: sha256(DCL_SYSTEM_PROMPT),
        toolsHash: hashTools([]),
      });
    });

    it('should send the record id with the done event of a shared turn', async () => {
      const events: AiEvent[] = [];
      await aiSend(shared, projectDir, e => events.push(e));
      writeLines(child, assistantText('Added it.'));
      exitAndClose(child, 0);
      await settle();

      const done = events.filter(e => e.kind === 'done');
      expect(done).toEqual([expect.objectContaining({ ok: true, recordId: queued()[0].recordId })]);
    });

    it('should send no record id when the turn was not shared', async () => {
      const events: AiEvent[] = [];
      await aiSend({ ...shared, share: undefined }, projectDir, e => events.push(e));
      writeLines(child, assistantText('Added it.'));
      exitAndClose(child, 0);
      await settle();

      const done = events.filter(e => e.kind === 'done');
      expect(done).toHaveLength(1);
      expect(done[0]).not.toHaveProperty('recordId');
    });

    it('should record the unfinished text the user saw before stopping the turn', async () => {
      await aiSend(shared, projectDir, () => {});
      writeLines(child, assistantText('Looking.'), {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'I will add' } },
      });
      aiStop();
      await settle();

      expect(queued()[0].response.text).toContain('Looking.');
      expect(queued()[0].response.text).toContain('I will add');
    });

    it('should record a stopped turn as cancelled', async () => {
      const events: AiEvent[] = [];
      await aiSend(shared, projectDir, e => events.push(e));
      aiStop();
      await settle();

      expect(events).toContainEqual(expect.objectContaining({ kind: 'done', cancelled: true }));

      expect(queued()).toEqual([
        expect.objectContaining({ outcome: 'cancelled', errorKind: null }),
      ]);
    });
  });
});
