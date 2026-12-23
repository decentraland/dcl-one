import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminTools as AdminToolsClass } from '../packs/smart_items/assets/admin_toolkit/AdminTools';
import type * as Config from '../packs/smart_items/assets/admin_toolkit/config';
import { fakeSdkEcs, loadScriptEngine, type ScriptEngine } from './script-harness';

const mocks = vi.hoisted(() => ({
  isServer: vi.fn(),
  mountPanel: vi.fn(),
  unmountPanel: vi.fn(),
  startServer: vi.fn(),
  stopServer: vi.fn(),
}));

vi.mock('@dcl/sdk/ecs', () => fakeSdkEcs());
vi.mock('@dcl/sdk/react-ecs', () => ({ ReactEcsRenderer: {} }));
vi.mock('@dcl/sdk/players', () => ({ default: {} }));
// One stub file stands for every `~system` module: the mock keeps the others.
vi.mock('~system/EngineApi', async original => ({
  ...(await original<object>()),
  isServer: mocks.isServer,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/mount', () => ({
  mountPanel: mocks.mountPanel,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/server', () => ({
  startServer: mocks.startServer,
}));

describe('AdminTools', () => {
  let ecs: ScriptEngine;
  let admin: AdminToolsClass;
  let getAdminConfig: typeof Config.getAdminConfig;

  const flushRoleCheck = () => new Promise(resolve => setTimeout(resolve, 0));

  beforeEach(async () => {
    vi.clearAllMocks();
    ecs = await loadScriptEngine();
    ({ getAdminConfig } = await import('../packs/smart_items/assets/admin_toolkit/config'));
    mocks.mountPanel.mockReturnValue(mocks.unmountPanel);
    mocks.startServer.mockReturnValue(mocks.stopServer);
    mocks.isServer.mockResolvedValue({ isServer: false });
    const { AdminTools } = await import('../packs/smart_items/assets/admin_toolkit/AdminTools');
    admin = new AdminTools('src', ecs.engine.addEntity());
  });

  describe('when it starts on a client', () => {
    beforeEach(async () => {
      admin.start();
      await flushRoleCheck();
    });

    it('should mount the admin panel, and not the server half', () => {
      expect(mocks.mountPanel).toHaveBeenCalledTimes(1);
      expect(mocks.startServer).not.toHaveBeenCalled();
    });

    it('should give the other files its settings', () => {
      expect(getAdminConfig().adminPermissions).toBe('PUBLIC');
    });

    describe('and its entity is removed', () => {
      beforeEach(async () => {
        ecs.engine.removeEntity(admin.entity);
        await ecs.engine.update(1);
      });

      it('should unmount the panel', () => {
        expect(mocks.unmountPanel).toHaveBeenCalledTimes(1);
      });

      it('should drop its settings', () => {
        expect(() => getAdminConfig()).toThrow('no settings');
      });
    });
  });

  describe('when its entity is removed before the role check resolves', () => {
    beforeEach(async () => {
      admin.start();
      ecs.engine.removeEntity(admin.entity);
      await flushRoleCheck();
    });

    it('should not mount the admin panel', () => {
      expect(mocks.mountPanel).not.toHaveBeenCalled();
    });
  });

  describe('when it starts on the server', () => {
    beforeEach(async () => {
      mocks.isServer.mockResolvedValue({ isServer: true });
      admin.start();
      await flushRoleCheck();
    });

    it('should start the server half, and no panel', () => {
      expect(mocks.startServer).toHaveBeenCalledTimes(1);
      expect(mocks.mountPanel).not.toHaveBeenCalled();
    });
  });

  describe('when the role check fails', () => {
    it('should mount the admin panel', async () => {
      mocks.isServer.mockRejectedValue(new Error('not available'));
      admin.start();
      await flushRoleCheck();
      expect(mocks.mountPanel).toHaveBeenCalledTimes(1);
      expect(mocks.startServer).not.toHaveBeenCalled();
    });
  });
});
