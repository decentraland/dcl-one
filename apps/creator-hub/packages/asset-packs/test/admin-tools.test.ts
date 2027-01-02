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
    // The item that a test starts stays in its scene, so each test has its own copy of the files.
    vi.resetModules();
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
      expect(getAdminConfig()).toBe(admin);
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

  describe('when the scene has a second Admin Tools item', () => {
    let second: AdminToolsClass;

    beforeEach(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { AdminTools } = await import('../packs/smart_items/assets/admin_toolkit/AdminTools');
      second = new AdminTools('src', ecs.engine.addEntity());
    });

    it.each([false, true])(
      'should leave the second one idle, and say so (on the server: %s)',
      async isServer => {
        mocks.isServer.mockResolvedValue({ isServer });
        admin.start();
        second.start();
        await flushRoleCheck();
        expect(mocks.startServer).toHaveBeenCalledTimes(isServer ? 1 : 0);
        expect(mocks.mountPanel).toHaveBeenCalledTimes(isServer ? 0 : 1);
        expect(getAdminConfig()).toBe(admin);
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('one Admin Tools item'));
      },
    );

    it('should keep the first one running when the second one is removed', async () => {
      admin.start();
      second.start();
      await flushRoleCheck();
      ecs.engine.removeEntity(second.entity);
      await ecs.engine.update(1);
      expect(mocks.unmountPanel).not.toHaveBeenCalled();
      expect(getAdminConfig()).toBe(admin);
    });

    it('should start one that comes after the first was removed', async () => {
      admin.start();
      await flushRoleCheck();
      ecs.engine.removeEntity(admin.entity);
      await ecs.engine.update(1);
      second.start();
      await flushRoleCheck();
      expect(mocks.mountPanel).toHaveBeenCalledTimes(2);
      expect(getAdminConfig()).toBe(second);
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
