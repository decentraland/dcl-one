import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, components, type Entity, type IEngine } from '@dcl/ecs';
import type * as CastModule from '../packs/smart_items/assets/admin_toolkit/cast';
import type * as Panel from '../packs/smart_items/assets/admin_toolkit/panel';

// The item's connection to the scene's stream and Cast room, from the panel's start: when it opens
// and closes, and how an admin becomes a presenter. The SDK's Cast handle is a stub.

type Following = Record<string, unknown> & { tag: 'following'; now: number };

const mocks = vi.hoisted(() => ({
  admin: true,
  src: undefined as string | undefined,
  handles: [] as {
    state: unknown;
    sent: unknown[];
    closed: boolean;
    listeners: Set<(state: unknown) => void>;
  }[],
  state: undefined as unknown,
}));

vi.mock('@dcl/sdk/ecs', () => vi.importActual('@dcl/ecs'));
vi.mock('@dcl/sdk/platform', () => ({ isMobile: () => false }));
vi.mock('@dcl/sdk/cast', () => ({
  openCast: () => {
    const handle = {
      state: mocks.state,
      sent: [] as unknown[],
      closed: false,
      listeners: new Set<(state: unknown) => void>(),
      send: (cmd: unknown) => void handle.sent.push(cmd),
      close: () => void (handle.closed = true),
      onChange: (listener: (state: unknown) => void) => {
        handle.listeners.add(listener);
        return () => handle.listeners.delete(listener);
      },
    };
    mocks.handles.push(handle);
    return handle;
  },
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/AdminPanel', () => ({
  renderAdminPanel: vi.fn(),
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/client', () => ({
  startClient: () => () => undefined,
  screenSrc: () => mocks.src,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/gatekeeper', () => ({
  loadRealm: async () => undefined,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/moderation', () => ({
  isAdmin: () => mocks.admin,
  refreshAdmins: async () => true,
}));

const ME = `0x${'a'.repeat(40)}`;
const IDLE: Following = {
  tag: 'following',
  now: 1_000,
  me: ME,
  presenters: [],
  show: { tag: 'none' },
  stream: { tag: 'none' },
  key: { tag: 'none' },
};
const presentation = (bot = 'bot-1'): Following => ({
  ...IDLE,
  show: { tag: 'slide' },
  stream: { tag: 'live', source: { kind: 'presentation', identity: bot } },
});
const PROMOTE = { do: 'promote', who: ME };

let engine: IEngine;
let unmount: () => void;
let cast: typeof CastModule;
let panel: typeof Panel;

async function start(screens = 2) {
  vi.resetModules();
  const { setAdminConfig } = await import('../packs/smart_items/assets/admin_toolkit/config');
  cast = await import('../packs/smart_items/assets/admin_toolkit/cast');
  panel = await import('../packs/smart_items/assets/admin_toolkit/panel');
  const { mountPanel } = await import('../packs/smart_items/assets/admin_toolkit/mount');
  engine = Engine();
  components.VideoPlayer(engine);
  const videoPlayers = Array.from({ length: screens }, (_, i) => ({
    entity: (600 + i) as Entity,
    customName: `${i}`,
  }));
  setAdminConfig({ videoControl: { isEnabled: true, videoPlayers } } as never, 512 as Entity);
  const renderer = { addUiRenderer: vi.fn(), removeUiRenderer: vi.fn() };
  unmount = mountPanel(engine, renderer as never, { getPlayer: () => ({ userId: ME }) } as never);
  await new Promise(resolve => setTimeout(resolve, 0));
  await engine.update(1);
}

/** The Cast room says something new. */
function change(next: object) {
  mocks.state = next;
  const handle = mocks.handles.at(-1)!;
  handle.state = next;
  for (const listener of handle.listeners) listener(next);
}

const sent = () => mocks.handles.flatMap(handle => handle.sent);

beforeEach(() => {
  mocks.admin = true;
  mocks.src = undefined;
  mocks.handles = [];
  mocks.state = IDLE;
});

afterEach(() => unmount());

describe('when the panel follows the Cast room', () => {
  it('should open it once for an admin, and close it when they are no longer one', async () => {
    await start();
    await engine.update(1);
    expect(mocks.handles).toHaveLength(1);
    mocks.admin = false;
    await engine.update(1);
    expect(mocks.handles[0].closed).toBe(true);
    expect(mocks.handles[0].listeners.size).toBe(0);
    expect(cast.castState()).toBeUndefined();
    mocks.admin = true;
    await engine.update(1);
    expect(mocks.handles).toHaveLength(2);
  });

  it('should not open it for a visitor, or for a scene with no screens', async () => {
    mocks.admin = false;
    await start();
    expect(mocks.handles).toHaveLength(0);
    unmount();
    mocks.admin = true;
    await start(0);
    expect(mocks.handles).toHaveLength(0);
  });

  it('should close it when the item is removed', async () => {
    await start();
    unmount();
    expect(mocks.handles[0].closed).toBe(true);
    await engine.update(1);
    expect(mocks.handles).toHaveLength(1);
  });

  it('should open the panel on DCL Cast when a presentation starts, and only then', async () => {
    await start();
    expect(panel.state.panelOpen).toBe(false);
    mocks.src = 'livekit-video://current-stream';
    change(presentation());
    expect(panel.state.panelOpen).toBe(true);
    panel.togglePanel();
    change({ ...presentation(), now: 2_000 });
    expect(panel.state.panelOpen).toBe(false);
  });
});

describe('when a presentation runs and the admin is not a presenter', () => {
  it('should ask once to make them one', async () => {
    await start();
    expect(sent()).toEqual([]);
    change(presentation());
    expect(sent()).toEqual([PROMOTE]);
    change({ ...presentation(), write: { of: 'promote' } });
    change({ ...presentation(), presenters: [ME] });
    // Someone took the role back: it is not taken again.
    change(presentation());
    await engine.update(1);
    expect(sent()).toHaveLength(1);
  });

  it('should ask nothing while they are one, or while another request is under way', async () => {
    await start();
    change({ ...presentation(), presenters: [ME] });
    unmount();
    mocks.state = IDLE;
    await start();
    change({ ...presentation(), write: { of: 'present' } });
    expect(sent()).toEqual([]);
    change(presentation());
    expect(sent()).toEqual([PROMOTE]);
  });

  it('should ask again for the next presentation', async () => {
    await start();
    change(presentation());
    change({ ...presentation(), presenters: [ME] });
    change(presentation('bot-2'));
    expect(sent()).toHaveLength(2);
    change({ ...presentation('bot-2'), presenters: [ME] });
    change(IDLE);
    change(presentation('bot-2'));
    expect(sent()).toHaveLength(3);
  });

  it('should wait before it asks again after a timeout, longer each time', async () => {
    await start();
    const failed = (now: number) => ({
      ...presentation(),
      now,
      error: { of: 'promote', code: 'timeout', retry: { tag: 'no' } },
    });
    change(presentation());
    change({ ...presentation(), write: { of: 'promote' } });
    change(failed(1_000));
    change(failed(2_900));
    expect(sent()).toHaveLength(1);
    change(failed(3_000));
    expect(sent()).toHaveLength(2);
    change({ ...failed(3_000), write: { of: 'promote' } });
    change(failed(3_000));
    change(failed(6_900));
    expect(sent()).toHaveLength(2);
    change(failed(7_000));
    expect(sent()).toHaveLength(3);
  });

  it('should not ask again after a refusal', async () => {
    await start();
    change(presentation());
    const refused = {
      ...presentation(),
      error: { of: 'promote', code: 'forbidden', retry: { tag: 'no' } },
    };
    change(refused);
    change({ ...refused, now: 900_000 });
    expect(sent()).toHaveLength(1);
  });
});
