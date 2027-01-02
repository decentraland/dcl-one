import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';
import type { AdminTools as AdminToolsClass } from '../packs/smart_items/assets/admin_toolkit/AdminTools';
import type * as Config from '../src/admin-toolkit-ui/config';
import { fakeSdkEcs, loadScriptEngine, type ScriptEngine } from './script-harness';

const mocks = vi.hoisted(() => ({
  isServer: vi.fn(),
  createAdminToolkitUI: vi.fn(),
  removeUiRenderer: vi.fn(),
  startLinkSync: vi.fn(),
  setLinkSync: vi.fn(),
}));

vi.mock('@dcl/sdk/ecs', () => fakeSdkEcs());
vi.mock('@dcl/sdk/react-ecs', () => ({
  ReactEcsRenderer: { removeUiRenderer: mocks.removeUiRenderer },
}));
vi.mock('@dcl/sdk/network', () => ({ syncEntity: vi.fn() }));
vi.mock('@dcl/sdk/players', () => ({ default: {} }));
// One stub file stands for every `~system` module: the mock keeps the others.
vi.mock('~system/EngineApi', async original => ({
  ...(await original<object>()),
  isServer: mocks.isServer,
}));
vi.mock('@dcl/asset-packs/dist/admin-toolkit-ui', async () => ({
  ...(await import('../src/admin-toolkit-ui/config')),
  createAdminToolkitUI: mocks.createAdminToolkitUI,
}));
vi.mock('@dcl/asset-packs/dist/admin-toolkit-ui/panel-api', () => ({
  getSceneAdminsCache: () => [],
  isPreview: () => false,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/AdminPanel', () => ({
  renderAdminPanel: vi.fn(),
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/links', () => ({
  startLinkSync: mocks.startLinkSync,
  setLinkSync: mocks.setLinkSync,
}));

describe('AdminTools', () => {
  let ecs: ScriptEngine;
  let admin: AdminToolsClass;
  let uiRoot: Entity;
  let getAdminConfigOrNull: typeof Config.getAdminConfigOrNull;

  const flushRoleCheck = () => new Promise(resolve => setTimeout(resolve, 0));

  beforeEach(async () => {
    vi.clearAllMocks();
    ecs = await loadScriptEngine();
    ({ getAdminConfigOrNull } = await import('../src/admin-toolkit-ui/config'));
    uiRoot = ecs.engine.addEntity();
    mocks.createAdminToolkitUI.mockReturnValue(uiRoot);
    mocks.isServer.mockResolvedValue({ isServer: false });
    const { AdminTools } = await import('../packs/smart_items/assets/admin_toolkit/AdminTools');
    admin = new AdminTools('src', ecs.engine.addEntity());
  });

  describe('when it starts on a client', () => {
    beforeEach(async () => {
      admin.start();
      await flushRoleCheck();
    });

    it('should mount the admin panel', () => {
      expect(mocks.createAdminToolkitUI).toHaveBeenCalledTimes(1);
    });

    it('should inject its config', () => {
      expect(getAdminConfigOrNull(ecs.engine)?.adminPermissions).toBe('PUBLIC');
    });

    it('should start the link buttons', () => {
      expect(mocks.startLinkSync).toHaveBeenCalledTimes(1);
      expect(mocks.setLinkSync).toHaveBeenCalledWith(mocks.startLinkSync.mock.results[0].value);
    });

    describe('and its entity is removed', () => {
      beforeEach(async () => {
        ecs.engine.removeEntity(admin.entity);
        await ecs.engine.update(1);
      });

      it('should unmount the panel', () => {
        expect(mocks.removeUiRenderer).toHaveBeenCalledWith(uiRoot);
        expect(ecs.engine.getEntityState(uiRoot)).toBe(ecs.EntityState.Removed);
      });

      it('should drop the injected config', () => {
        expect(getAdminConfigOrNull(ecs.engine)).toBeNull();
      });

      it('should stop the link buttons', () => {
        expect(mocks.setLinkSync).toHaveBeenLastCalledWith(null);
      });
    });
  });

  describe('when it starts with the link buttons turned off', () => {
    beforeEach(async () => {
      admin.linkButtonsControl = { isEnabled: false };
      admin.start();
      await flushRoleCheck();
    });

    it('should mount the admin panel without them', () => {
      expect(mocks.createAdminToolkitUI).toHaveBeenCalledTimes(1);
      expect(mocks.startLinkSync).not.toHaveBeenCalled();
    });
  });

  describe('when mounting the panel fails', () => {
    beforeEach(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.startLinkSync.mockImplementationOnce(() => {
        throw new Error('no comms');
      });
      admin.start();
      await flushRoleCheck();
    });

    it('should not mount it a second time, and say why it failed', () => {
      expect(mocks.createAdminToolkitUI).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith('Admin Tools could not start', expect.any(Error));
    });
  });

  describe('when its entity is removed before the role check resolves', () => {
    beforeEach(async () => {
      admin.start();
      ecs.engine.removeEntity(admin.entity);
      await flushRoleCheck();
    });

    it('should not mount the admin panel', () => {
      expect(mocks.createAdminToolkitUI).not.toHaveBeenCalled();
    });
  });

  describe('when it starts on the server', () => {
    beforeEach(async () => {
      mocks.isServer.mockResolvedValue({ isServer: true });
      admin.start();
      await flushRoleCheck();
    });

    it('should not mount the admin panel', () => {
      expect(mocks.createAdminToolkitUI).not.toHaveBeenCalled();
    });
  });
});
