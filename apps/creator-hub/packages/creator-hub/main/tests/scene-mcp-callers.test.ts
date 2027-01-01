import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { AI_ASK_REQUEST, AI_SCENE_OP_REQUEST } from '/shared/types/ipc';

// An editor window that runs every scene op it is sent, so mutations from the in-app assistant
// and from an outside agent land on one shared undo stack, as they do in the app.
const windowMock = vi.hoisted(() => ({
  ops: [] as string[],
  // How many questions reached the chat.
  asks: 0,
  // While set, ops are answered only when the test says so, to leave another one waiting.
  held: null as null | (() => void)[],
  resolve: null as null | ((id: string, ok: boolean, payload: unknown) => void),
}));
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../src/modules/window', () => ({
  getWindow: () => ({
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, req: { id: string; op: string }) => {
        if (channel === AI_ASK_REQUEST) windowMock.asks += 1;
        if (channel !== AI_SCENE_OP_REQUEST) return;
        windowMock.ops.push(req.op);
        const answer = () => windowMock.resolve?.(req.id, true, {});
        if (windowMock.held !== null) windowMock.held.push(answer);
        else queueMicrotask(answer);
      },
    },
  }),
}));
vi.mock('../src/mainWindow', () => ({ MAIN_WINDOW_ID: 'main' }));
const gatewayMock = vi.hoisted(() => ({
  callExplorerTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
  launchPreview: vi.fn(),
  previewStatus: vi.fn(),
  stopPreview: vi.fn(),
}));
vi.mock('../src/modules/explorer-gateway', () => ({
  ...gatewayMock,
  explorerTools: () => [{ name: 'walk' }],
  onExplorerToolsChanged: () => () => {},
  gatewayProject: () => null,
  stopExplorerGateway: vi.fn(),
}));

import {
  ensureSceneMcpServer,
  getExternalMcpInfo,
  getTurnMutations,
  onExternalMcpClientConnected,
  resolveSceneOp,
  revertTurn,
  setExternalMcpAccess,
  setSceneMcpProject,
  startSceneTurn,
  stopSceneMcpServer,
  TURN_SCENE_CLOSED,
  TURN_SCENE_CLOSED_ASK,
} from '../src/modules/scene-mcp';

windowMock.resolve = resolveSceneOp;

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };

const OTHER_SCENE = '/scenes/other';
let projectDir: string;
let assistant: Client;
let outside: Client;

async function open(url: string, token: string, name = 'test'): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name, version: '1.2.3' });
  await client.connect(transport);
  return client;
}

const createEntity = (client: Client) =>
  client.callTool({ name: 'create_entity', arguments: { name: 'Box' } }) as Promise<ToolResult>;

beforeAll(async () => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-mcp-callers-'));
  const info = await ensureSceneMcpServer();
  setExternalMcpAccess(true);
  const external = (await getExternalMcpInfo())!;
  assistant = await open(info.url, info.token);
  outside = await open(external.url, external.token);
});

afterAll(async () => {
  await assistant.close();
  stopSceneMcpServer();
  fs.rmSync(projectDir, { recursive: true, force: true });
});

beforeEach(() => {
  setSceneMcpProject(projectDir);
  startSceneTurn(projectDir);
  windowMock.ops.length = 0;
  windowMock.asks = 0;
  windowMock.held = null;
  vi.clearAllMocks();
});

describe('reverting an in-app turn', () => {
  describe('when only the assistant changed the scene', () => {
    it('should count its changes and undo exactly that many steps', async () => {
      await createEntity(assistant);
      await createEntity(assistant);
      windowMock.ops.length = 0;

      expect(await revertTurn(getTurnMutations())).toBe('reverted');

      expect(getTurnMutations()).toBe(2);
      expect(windowMock.ops).toEqual(['undo', 'undo']);
    });
  });

  describe('when an outside agent changed the scene during the turn', () => {
    it('should not count its change and refuse to undo anything', async () => {
      await createEntity(assistant);
      await createEntity(outside);
      windowMock.ops.length = 0;

      expect(await revertTurn(getTurnMutations())).toBe('blocked');

      expect(getTurnMutations()).toBe(1);
      expect(windowMock.ops).toEqual([]);
    });
  });
});

describe("when the scene of the assistant's turn is not the open one", () => {
  const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<ToolResult>;
  const TOOLS: [string, Record<string, unknown>?][] = [
    ['create_entity', { name: 'Box' }],
    ['get_selection'],
    ['get_project_info'],
    ['scene_state'],
    ['entity_detail', { entity: 512 }],
    ['editor_screenshot'],
    ['launch_preview'],
    ['preview_status'],
    ['stop_preview'],
    ['explorer_call', { tool: 'walk' }],
    ['explorer_walk'],
  ];

  describe.each([
    ['another scene is open', OTHER_SCENE],
    ['no scene is open', null],
  ])('and %s', (_, open) => {
    beforeEach(() => {
      setSceneMcpProject(open);
    });

    it.each(TOOLS)('should refuse %s', async (name, args) => {
      const res = await call(assistant, name, args);

      expect([res.isError, res.content[0].text]).toEqual([true, TURN_SCENE_CLOSED]);
    });

    it('should reach neither the editor nor the preview', async () => {
      for (const [name, args] of TOOLS) await call(assistant, name, args);

      expect(windowMock.ops).toEqual([]);
      for (const fn of Object.values(gatewayMock)) expect(fn).not.toHaveBeenCalled();
    });

    it('should tell the agent the user cannot be asked, instead of waiting', async () => {
      const res = await call(assistant, 'ask_user', { question: 'Red or blue?' });

      expect([res.isError, res.content[0].text]).toEqual([true, TURN_SCENE_CLOSED_ASK]);
      expect(windowMock.asks).toBe(0);
    });

    it('should undo nothing', async () => {
      expect(await revertTurn(2)).toBe('scene_closed');
      expect(windowMock.ops).toEqual([]);
    });
  });

  describe('and an operation was waiting for another one when it changed', () => {
    let undo: Promise<string>;

    beforeEach(async () => {
      windowMock.held = [];
      void createEntity(assistant);
      await vi.waitFor(() => expect(windowMock.held).toHaveLength(1));
      undo = revertTurn(1);
      setSceneMcpProject(OTHER_SCENE);
    });

    it('should not run it, and say so', async () => {
      windowMock.held?.[0]();

      expect(await undo).toBe('scene_closed');
      expect(windowMock.ops).toEqual(['create_entity']);
    });

    it('should not run it either once a turn starts in the open scene', async () => {
      startSceneTurn(OTHER_SCENE);
      windowMock.held?.[0]();

      expect(await undo).toBe('scene_closed');
      expect(windowMock.ops).toEqual(['create_entity']);
    });
  });

  it('should stop an undo of several steps when a turn starts in another scene', async () => {
    windowMock.held = [];
    const undo = revertTurn(3);
    await vi.waitFor(() => expect(windowMock.held).toHaveLength(1));
    setSceneMcpProject(OTHER_SCENE);
    startSceneTurn(OTHER_SCENE);
    const [answer] = windowMock.held;
    windowMock.held = null;
    answer();

    expect(await undo).toBe('scene_closed');
    expect(windowMock.ops).toEqual(['undo']);
  });

  it('should let an outside agent change the open scene', async () => {
    setSceneMcpProject(OTHER_SCENE);

    const res = await createEntity(outside);

    expect(res.isError).toBeFalsy();
    expect(windowMock.ops).toEqual(['create_entity']);
  });

  describe('and it is opened again', () => {
    beforeEach(async () => {
      await createEntity(assistant);
      setSceneMcpProject(null);
      setSceneMcpProject(projectDir);
      windowMock.ops.length = 0;
    });

    it('should run the tools of the turn again', async () => {
      const res = await createEntity(assistant);

      expect(res.isError).toBeFalsy();
      expect(windowMock.ops).toEqual(['create_entity']);
    });

    it('should undo nothing, since the undo history went with the closed editor', async () => {
      expect(await revertTurn(1)).toBe('scene_closed');
      expect(windowMock.ops).toEqual([]);
    });
  });
});

describe('a scene tool called with no scene open', () => {
  it('should fail at once without reaching the editor', async () => {
    setSceneMcpProject(null);

    const res = await createEntity(outside);

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toBe('No scene is open.');
    expect(windowMock.ops).toEqual([]);
  });
});

describe('connecting to the server', () => {
  const connected = vi.fn();

  beforeEach(() => {
    connected.mockClear();
    onExternalMcpClientConnected(connected);
  });

  it('should report an outside agent once, with the name it gives itself', async () => {
    const { url, token } = (await getExternalMcpInfo())!;

    const agent = await open(url, token, 'claude-code');
    await agent.listTools();
    await agent.close();

    expect(connected).toHaveBeenCalledTimes(1);
    expect(connected).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'claude-code', version: '1.2.3' }),
    );
  });

  it('should not report the in-app assistant', async () => {
    const { url, token } = await ensureSceneMcpServer();

    const inApp = await open(url, token, 'claude-code');
    await inApp.close();

    expect(connected).not.toHaveBeenCalled();
  });
});
