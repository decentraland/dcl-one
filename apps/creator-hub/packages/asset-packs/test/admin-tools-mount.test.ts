import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, type IEngine } from '@dcl/ecs';
import { mountPanel } from '../packs/smart_items/assets/admin_toolkit/mount';

// How the panel gets on a player's screen. The admin list decides who sees it, so a first read of
// the list that fails must not leave an admin without it until they reload.

const mocks = vi.hoisted(() => ({
  refreshAdmins: vi.fn(),
  stopClient: vi.fn(),
  /** The server answered, or said that the admins changed. */
  readAdmins: () => {},
}));

vi.mock('@dcl/sdk/ecs', () => vi.importActual('@dcl/ecs'));
vi.mock('@dcl/sdk/platform', () => ({ isMobile: () => false }));
vi.mock('../packs/smart_items/assets/admin_toolkit/AdminPanel', () => ({
  renderAdminPanel: vi.fn(),
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/cast', () => ({}));
vi.mock('../packs/smart_items/assets/admin_toolkit/client', () => ({
  startClient: (_: unknown, readAdmins: () => void) => {
    mocks.readAdmins = readAdmins;
    return mocks.stopClient;
  },
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/config', () => ({
  getAdminConfig: () => ({ videoControl: { isEnabled: false } }),
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/gatekeeper', () => ({
  loadRealm: async () => undefined,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/moderation', () => ({
  isAdmin: () => false,
  refreshAdmins: mocks.refreshAdmins,
}));

describe('when the item starts for a player', () => {
  const renderer = { addUiRenderer: vi.fn(), removeUiRenderer: vi.fn() };
  let engine: IEngine;
  let unmount: () => void;

  const run = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      await engine.update(1);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.refreshAdmins.mockResolvedValue(false);
    engine = Engine();
    unmount = mountPanel(engine, renderer as never, { getPlayer: () => null } as never);
    await run(1);
  });

  it('should draw without waiting for the admin list', () => {
    expect(renderer.addUiRenderer).toHaveBeenCalledTimes(1);
  });

  it('should read the admin list every 5 seconds until a read works, and then stop', async () => {
    await run(10);
    expect(mocks.refreshAdmins).toHaveBeenCalledTimes(3);
    mocks.refreshAdmins.mockResolvedValue(true);
    await run(30);
    expect(mocks.refreshAdmins).toHaveBeenCalledTimes(4);
  });

  it('should read the list when the server asks for it, and again while that read fails', async () => {
    mocks.refreshAdmins.mockResolvedValue(true);
    await run(10);
    mocks.refreshAdmins.mockClear();
    mocks.refreshAdmins.mockResolvedValue(false);
    mocks.readAdmins();
    await run(5);
    expect(mocks.refreshAdmins).toHaveBeenCalledTimes(2);
    mocks.refreshAdmins.mockResolvedValue(true);
    await run(20);
    expect(mocks.refreshAdmins).toHaveBeenCalledTimes(3);
  });

  it('should stop everything when the item is removed', async () => {
    unmount();
    await run(20);
    expect(mocks.refreshAdmins).toHaveBeenCalledTimes(1);
    expect(mocks.stopClient).toHaveBeenCalledTimes(1);
    expect(renderer.removeUiRenderer).toHaveBeenCalledTimes(1);
  });
});
