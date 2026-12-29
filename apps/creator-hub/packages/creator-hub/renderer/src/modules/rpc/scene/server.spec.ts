import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTransport, RPC } from '@dcl/mini-rpc';

import type { Project } from '/shared/types/projects';

import { ai, fs, npm, pkg, recording } from '#preload';

import { store } from '/@/modules/store';
import { actions as aiActions } from '/@/modules/store/ai';
import { t } from '/@/modules/store/translation/utils';
import { actions as workspaceActions } from '/@/modules/store/workspace';
import { setActiveRecordingSession } from '/@/modules/recording/session';

import { SceneRpcServer } from './server';

/** The real store module boots the app on import. */
vi.mock('/@/modules/store', async () => {
  const { createTestStore } = await import('../../../../tests/utils/testStore');
  return { store: createTestStore() };
});

const PROJECT = {
  id: 'project-id',
  path: '/scenes/my-scene',
  title: 'My scene',
  scene: { base: '0,0', parcels: ['0,0'] },
} as Project;

describe('SceneRpcServer notify_scene_metadata', () => {
  let inspector: RPC<string, any, any>;

  const notify = (title: string, base: string) =>
    inspector.request('notify_scene_metadata', { title, scene: { base, parcels: [base] } });
  const storedProject = () => store.getState().editor.project;

  beforeEach(async () => {
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    store.dispatch(
      workspaceActions.createProject.fulfilled(PROJECT, 'request-id', undefined as never),
    );
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
    await notify('My scene', '0,0');
  });

  afterEach(() => {
    store.dispatch(workspaceActions.updateProject({ ...PROJECT }));
  });

  describe('when the publish dialog moved the scene and the editor then reports a new title', () => {
    beforeEach(async () => {
      store.dispatch(
        workspaceActions.updateProject({
          ...PROJECT,
          scene: { base: '50,60', parcels: ['50,60'] },
        }),
      );
      await notify('Renamed', '0,0');
    });

    it('should take the title', () => {
      expect(storedProject()?.title).toBe('Renamed');
    });

    it('should keep the parcels picked for publishing', () => {
      expect(storedProject()?.scene).toEqual({ base: '50,60', parcels: ['50,60'] });
    });
  });

  describe('when the editor reports a layout that changed', () => {
    it('should take it', async () => {
      await notify('My scene', '70,80');

      expect(storedProject()?.scene).toEqual({ base: '70,80', parcels: ['70,80'] });
    });
  });
});

describe('SceneRpcServer notify_scene_metadata from an editor that never took the pick', () => {
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    store.dispatch(
      workspaceActions.createProject.fulfilled(PROJECT, 'request-id', undefined as never),
    );
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
    store.dispatch(
      workspaceActions.updateProject({ ...PROJECT, scene: { base: '50,60', parcels: ['50,60'] } }),
    );
  });

  afterEach(() => {
    store.dispatch(workspaceActions.updateProject({ ...PROJECT }));
  });

  describe('when its first notice still carries the layout it opened with', () => {
    beforeEach(async () => {
      await inspector.request('notify_scene_metadata', {
        title: 'Renamed',
        scene: { parcels: ['0,0'], base: '0,0' },
      });
    });

    it('should keep the parcels picked for publishing', () => {
      expect(store.getState().editor.project?.scene).toEqual({
        base: '50,60',
        parcels: ['50,60'],
      });
    });

    it('should take the title', () => {
      expect(store.getState().editor.project?.title).toBe('Renamed');
    });
  });
});

describe('SceneRpcServer get_sdk_version', () => {
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
  });

  describe('when the scene has the SDK installed', () => {
    beforeEach(() => {
      vi.mocked(pkg.getPackageVersion).mockResolvedValue('7.31.0');
    });

    it('should answer with the installed version', async () => {
      expect(await inspector.request('get_sdk_version', {})).toEqual({ version: '7.31.0' });
    });

    it('should read the @dcl/sdk of the open scene', async () => {
      await inspector.request('get_sdk_version', {});
      expect(pkg.getPackageVersion).toHaveBeenCalledWith(PROJECT.path, '@dcl/sdk');
    });
  });

  describe('when the SDK version cannot be read', () => {
    it('should answer with no version for a scene without the SDK', async () => {
      vi.mocked(pkg.getPackageVersion).mockResolvedValue(null);
      expect(await inspector.request('get_sdk_version', {})).toEqual({ version: null });
    });

    it('should answer with no version when reading it fails', async () => {
      const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(pkg.getPackageVersion).mockRejectedValue(new Error('unreadable'));
      expect(await inspector.request('get_sdk_version', {})).toEqual({ version: null });
      logError.mockRestore();
    });
  });
});

describe('SceneRpcServer record_events', () => {
  let inspector: RPC<string, any, any>;
  const click = { t: 1, kind: 'click', text: 'Clicked "Play"' };

  beforeEach(() => {
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
  });

  afterEach(() => {
    setActiveRecordingSession(null);
  });

  describe('when a recording is running', () => {
    beforeEach(() => {
      setActiveRecordingSession('s1');
    });

    it('should send what the inspector captured to main under that session', async () => {
      await inspector.request('record_events', { events: [click] });

      expect(recording.sendEvents).toHaveBeenCalledWith('s1', [click]);
    });

    it('should drop entries that are not events', async () => {
      await inspector.request('record_events', { events: [null, click, 'nope'] });

      expect(recording.sendEvents).toHaveBeenCalledWith('s1', [click]);
    });
  });

  describe('when no recording is running', () => {
    it('should forward nothing', async () => {
      await inspector.request('record_events', { events: [click] });

      expect(recording.sendEvents).not.toHaveBeenCalled();
    });
  });
});

describe('SceneRpcServer open_directory', () => {
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    vi.mocked(fs.resolveWithin).mockImplementation(async (base, path) => `${base}/${path}`);
    vi.mocked(fs.resolveWritableWithin).mockImplementation(async (base, path) => {
      if (path.startsWith('node_modules')) throw new Error(`The editor cannot modify "${path}"`);
      return `${base}/${path}`;
    });
    vi.mocked(fs.isDirectory).mockResolvedValue(false);
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
  });

  afterEach(() => {
    vi.mocked(fs.resolveWithin).mockReset();
    vi.mocked(fs.resolveWritableWithin).mockReset();
    vi.mocked(fs.isDirectory).mockReset();
  });

  it('should create a missing folder through the writable check', async () => {
    await inspector.request('open_directory', { path: 'assets/new', createIfNotExists: true });

    expect(fs.mkdir).toHaveBeenCalledWith('/scenes/my-scene/assets/new');
  });

  it('should not create a folder the editor may not write', async () => {
    await expect(
      inspector.request('open_directory', { path: 'node_modules', createIfNotExists: true }),
    ).rejects.toThrow();

    expect(fs.mkdir).not.toHaveBeenCalled();
  });
});

describe('SceneRpcServer open_project_file', () => {
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
  });

  it('should ask main to open the file the panel picked', async () => {
    await inspector.request('open_project_file', { path: 'design/gdd.md' });

    expect(ai.openProjectFile).toHaveBeenCalledWith('design/gdd.md');
  });

  it('should ignore an empty path', async () => {
    await inspector.request('open_project_file', { path: ' ' });

    expect(ai.openProjectFile).not.toHaveBeenCalled();
  });
});

describe('SceneRpcServer run_ai_quick_action', () => {
  let inspector: RPC<string, any, any>;
  const settings = store.getState().workspace.settings;
  const setAiAssistant = (aiAssistant: boolean) =>
    store.dispatch(
      workspaceActions.updateSettings.fulfilled(undefined, 'request-id', {
        ...settings,
        aiAssistant,
      }),
    );

  beforeEach(() => {
    store.dispatch(aiActions.consumeDraftPrompt());
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
  });

  afterEach(() => setAiAssistant(true));

  describe('when the AI assistant is on', () => {
    it('should seed the composer with the quick action prompt', async () => {
      await inspector.request('run_ai_quick_action', { id: 'plan_game' });

      expect(store.getState().ai.draftPrompt).toMatchObject({
        text: t('editor.ai.quick_actions.plan_game.prompt'),
        mode: 'quick_action',
      });
    });

    it('should ignore an action it does not know', async () => {
      await inspector.request('run_ai_quick_action', { id: 'delete_everything' });

      expect(store.getState().ai.draftPrompt).toBeNull();
    });
  });

  describe('when the AI assistant is off', () => {
    beforeEach(() => setAiAssistant(false));

    it('should tell the creator to turn it on instead', async () => {
      await inspector.request('run_ai_quick_action', { id: 'social_posts' });

      expect(store.getState().ai.draftPrompt).toBeNull();
      expect(store.getState().snackbar.notifications.at(-1)).toMatchObject({
        message: t('editor.ai.quick_actions.turn_on'),
      });
    });
  });
});

describe('SceneRpcServer save_publish_rules', () => {
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    vi.mocked(fs.resolveWithin).mockImplementation(async (base, path) => `${base}/${path}`);
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new SceneRpcServer(host, PROJECT);
    inspector = new RPC('SceneRpcOutbound', iframe);
  });

  afterEach(() => {
    vi.mocked(fs.resolveWithin).mockReset();
  });

  it("should write the scene's .dclignore", async () => {
    await inspector.request('save_publish_rules', { content: 'prototypes\n' });

    expect(fs.resolveWithin).toHaveBeenCalledWith('/scenes/my-scene', '.dclignore');
    expect(fs.writeFile).toHaveBeenCalledWith('/scenes/my-scene/.dclignore', 'prototypes\n');
  });

  it('should refuse content that is not a publish list', async () => {
    await expect(
      inspector.request('save_publish_rules', { content: 'a'.repeat(64 * 1024 + 1) }),
    ).rejects.toThrow();
    await expect(inspector.request('save_publish_rules', { content: 42 })).rejects.toThrow();

    expect(fs.writeFile).not.toHaveBeenCalled();
  });
});

describe('SceneRpcServer notify_smart_items', () => {
  it('should show how many smart items of the scene are outdated', async () => {
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new SceneRpcServer(host, PROJECT);
    const inspector = new RPC<string, any, any>('SceneRpcOutbound', iframe);
    await inspector.request('notify_smart_items', { status: 'outdated', count: 2 });

    expect(store.getState().snackbar.notifications).toContainEqual(
      expect.objectContaining({ type: 'outdated-smart-items', count: 2 }),
    );
  });
});

describe('SceneRpcServer update_sdk', () => {
  describe('when a second update is asked for while the first still reads the installed versions', () => {
    let inspector: RPC<string, any, any>;
    let finishRead: (version: string) => void;

    beforeEach(() => {
      const host = new InMemoryTransport();
      const iframe = new InMemoryTransport();
      host.connect(iframe);
      iframe.connect(host);
      const project = {
        ...PROJECT,
        dependencyAvailableUpdates: { '@dcl/sdk': { current: '7.34.0', latest: '7.35.1' } },
      } as Project;
      store.dispatch(
        workspaceActions.createProject.fulfilled(project, 'request-id', undefined as never),
      );
      new SceneRpcServer(host, project);
      inspector = new RPC('SceneRpcOutbound', iframe);
      vi.mocked(npm.install).mockClear();
      vi.mocked(pkg.getPackageVersion).mockReset();
      vi.mocked(pkg.getPackageVersion).mockReturnValueOnce(
        new Promise(resolve => {
          finishRead = resolve;
        }),
      );
    });

    afterEach(() => {
      vi.mocked(pkg.getPackageVersion).mockReset();
      store.dispatch(workspaceActions.updateProject({ ...PROJECT }));
    });

    it('should refuse the second one and install once', async () => {
      const first = inspector.request('update_sdk', {});
      await vi.waitFor(() => expect(pkg.getPackageVersion).toHaveBeenCalled());

      const second = await inspector.request('update_sdk', {});
      finishRead('7.34.0');

      expect(second).toEqual({ ok: false });
      expect(await first).toEqual({ ok: true });
      expect(npm.install).toHaveBeenCalledTimes(1);
    });
  });
});
