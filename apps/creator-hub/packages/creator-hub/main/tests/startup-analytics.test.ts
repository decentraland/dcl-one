import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VERSION = '1.2.0';

const mocks = vi.hoisted(() => ({
  userData: '',
  track: vi.fn(),
  logError: vi.fn(),
  openWindow: vi.fn(),
  handleAppArguments: vi.fn(),
  flushPendingDeeplink: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    requestSingleInstanceLock: () => true,
    on: vi.fn(),
    whenReady: () => Promise.resolve(),
    getVersion: () => VERSION,
    setAsDefaultProtocolClient: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn(),
  },
  systemPreferences: { setUserDefault: vi.fn() },
}));
vi.mock('@sentry/electron/main', () => ({
  init: vi.fn(),
  captureException: vi.fn(),
  flush: vi.fn(),
  setUser: vi.fn(),
}));
vi.mock('electron-log/main', () => ({
  default: { initialize: vi.fn(), info: vi.fn(), warn: vi.fn(), error: mocks.logError },
}));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@segment/analytics-node', () => ({
  // The code calls this mock with `new`, so it needs a `function`, not an arrow function.
  Analytics: vi.fn().mockImplementation(function () {
    return { track: mocks.track, identify: vi.fn() };
  }),
}));

vi.mock('/@/mainWindow', () => ({ restoreOrCreateMainWindow: mocks.openWindow }));
vi.mock('../src/modules/app-args-handle', () => ({
  handleAppArguments: mocks.handleAppArguments,
}));
vi.mock('../src/modules/deeplink', () => ({
  DEEPLINK_PROTOCOL: 'dcl-creator-hub',
  flushPendingDeeplink: mocks.flushPendingDeeplink,
  handleDeeplink: vi.fn(),
  shouldRegisterProtocolClient: () => false,
}));
vi.mock('../src/modules/electron', () => ({
  getUserDataPath: () => mocks.userData,
  getAppHomeLegacy: () => path.join(mocks.userData, 'legacy'),
  getHome: () => mocks.userData,
  getWorkspaceConfigPath: vi.fn(),
  getEnvOverride: () => null,
  setEnvOverride: vi.fn(),
}));

vi.mock('/@/security-restrictions', () => ({}));
vi.mock('/@/modules/bin', () => ({ FORCE_KILL_TIMEOUT_MS: 0, killAllUtilityProcesses: vi.fn() }));
vi.mock('/@/modules/ipc', () => ({ initIpc: vi.fn() }));
vi.mock('/@/modules/cli', () => ({ deployServer: null, killAllPreviews: vi.fn() }));
vi.mock('/@/modules/bevy-realm', () => ({ killAllRealms: vi.fn() }));
vi.mock('/@/modules/project-watcher', () => ({ stopAllProjectWatchers: vi.fn() }));
vi.mock('/@/modules/inspector', () => ({ killInspectorServer: vi.fn() }));
vi.mock('/@/modules/ai', () => ({ aiStop: vi.fn() }));
vi.mock('/@/modules/recording', () => ({
  abort: vi.fn(),
  abortTranscription: vi.fn(),
  waitForPendingStops: vi.fn(),
}));
vi.mock('/@/modules/recording/retention', () => ({
  pruneOldSessions: vi.fn(async () => undefined),
  sweepLeftovers: vi.fn(),
}));
vi.mock('/@/modules/scene-mcp', () => ({ stopSceneMcpServer: vi.fn() }));
vi.mock('/@/modules/mcp-discovery', () => ({
  clearMcpDiscovery: vi.fn(),
  initMcpDiscovery: vi.fn(),
  stopWatchingAccessRequests: vi.fn(),
}));
vi.mock('/@/modules/explorer-gateway', () => ({ stopExplorerGateway: vi.fn() }));
vi.mock('../src/modules/appimage', () => ({
  registerAppImageProtocolClient: vi.fn(),
  runningAppImage: vi.fn(),
}));
vi.mock('../src/modules/code', () => ({ addEditorsPathsToConfig: vi.fn() }));

/** Starts the app from its entry point, on fresh modules as a new process would. */
async function launch() {
  vi.resetModules();
  mocks.track.mockClear();
  mocks.flushPendingDeeplink.mockReset();
  const started = new Promise<void>((resolve, reject) => {
    mocks.flushPendingDeeplink.mockImplementation(async () => resolve());
    // The entry point only logs a failed startup, so without this the test would just time out.
    mocks.logError.mockReset().mockImplementation((message, error) => {
      if (message === 'Failed create window:') reject(error);
    });
  });
  await Promise.all([import('../src/index'), started]);
  return mocks.track.mock.calls.map(([params]) => params);
}

/** What the renderer does as it starts: it asks main for the anonymous id. */
async function rendererAsksForAnonymousId() {
  const { getAnonymousId } = await import('../src/modules/analytics');
  await getAnonymousId();
}

async function readConfig() {
  const { CONFIG_PATH } = await import('../src/modules/config');
  return JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8'));
}

describe('when the app starts', () => {
  beforeEach(async () => {
    vi.resetModules();
    mocks.userData = await fs.mkdtemp(path.join(os.tmpdir(), 'creator-hub-startup-'));
    mocks.openWindow.mockReset().mockImplementation(rendererAsksForAnonymousId);
    mocks.handleAppArguments.mockReset();
    vi.stubEnv('VITE_SEGMENT_CREATORS_HUB_API_KEY', 'test-write-key');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(mocks.userData, { recursive: true, force: true });
  });

  describe('and it is the first launch of a fresh install', () => {
    it('should track the install once, before the editor opening, under one anonymous id', async () => {
      const events = await launch();

      expect(events.map(({ event }) => event)).toEqual(['Install Creator Hub', 'Open Editor']);
      expect(events[0].properties.version).toBe(VERSION);
      const { userId, installedAt, lastVersion } = await readConfig();
      expect(events.map(({ anonymousId }) => anonymousId)).toEqual([userId, userId]);
      expect(installedAt).toEqual(expect.any(String));
      expect(lastVersion).toBe(VERSION);
    });

    it('should not track the install again on the next launch', async () => {
      await launch();

      const events = await launch();

      expect(events.map(({ event }) => event)).toEqual(['Open Editor']);
    });
  });

  describe('and a deeplink in the launch arguments opens the window first', () => {
    it('should track the install before the window can open', async () => {
      let opened: Promise<void> | undefined;
      let trackedBeforeOpening: number | undefined;
      mocks.handleAppArguments.mockImplementation(() => {
        trackedBeforeOpening = mocks.track.mock.calls.length;
        opened = rendererAsksForAnonymousId();
      });
      mocks.openWindow.mockImplementation(() => opened);

      const events = await launch();

      expect(trackedBeforeOpening).toBe(1);
      expect(events.map(({ event }) => event)).toEqual(['Install Creator Hub', 'Open Editor']);
    });
  });

  describe('and an earlier version left an anonymous id but no install date', () => {
    it('should not take the existing user for a new install', async () => {
      const { CONFIG_PATH } = await import('../src/modules/config');
      await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
      await fs.writeFile(CONFIG_PATH, JSON.stringify({ version: 2, userId: 'existing-id' }));

      const events = await launch();

      expect(events.map(({ event }) => event)).toEqual(['Open Editor']);
      expect(events[0].anonymousId).toBe('existing-id');
    });
  });

  describe('and there is no analytics key', () => {
    it('should track nothing', async () => {
      vi.stubEnv('VITE_SEGMENT_CREATORS_HUB_API_KEY', '');

      expect(await launch()).toEqual([]);
    });
  });
});
