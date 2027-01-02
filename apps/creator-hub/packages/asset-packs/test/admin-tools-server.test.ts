import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity, IEngine } from '@dcl/ecs';
import type * as Ecs from '@dcl/ecs';
import type * as ByteBuffer from '@dcl/ecs/dist/serialization/ByteBuffer';
import type * as Client from '../packs/smart_items/assets/admin_toolkit/client';

// The exchange between the scene's multiplayer server and the players' scenes. The server and each
// player load the item's modules on their own and have their own engine, as in a scene; the network
// between them carries each message as the SDK does, through its schema and to the peers it names.

type Handler = (data: unknown, context?: { from: string }) => void;
type Message = { type: string; data: Record<string, unknown>; from: string; to?: string[] };

const world = vi.hoisted(() => ({
  /** The peer whose modules are loading. */
  loading: '',
  rooms: new Map<string, unknown>(),
  preview: false,
  /** What the gatekeeper answers to the admin list; `undefined`: it is down. */
  admins: [] as string[] | undefined,
  adminReads: 0,
  /** While set, each read of the admin list waits here for the test to answer it. */
  heldReads: undefined as (() => void)[] | undefined,
  storage: new Map<string, string>(),
  storageDown: false,
  storageWrites: 0,
  /** While set, each call to the storage waits here for the test to let it go on. */
  heldStorage: undefined as (() => void)[] | undefined,
  /** The runtime never says which deployment this is. */
  sceneInformationHangs: false,
  deployment: 'scene-1',
}));

const SERVER = 'authoritative-server';
const sent: Message[] = [];

class Room {
  handlers = new Map<string, Set<Handler>>();
  readyListeners = new Set<(ready: boolean) => void>();
  ready = true;
  /** A server that stopped takes and sends nothing. */
  alive = true;
  constructor(
    private id: string,
    private schemas: Record<string, Ecs.ISchema<unknown>>,
    private ecs: typeof Ecs,
  ) {}
  isReady = () => this.ready;
  onReady(listener: (ready: boolean) => void) {
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }
  onMessage(type: string, handler: Handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(handler);
    return () => this.handlers.get(type)!.delete(handler);
  }
  async send(type: string, data: never, options?: { to?: string[] }) {
    if (!this.alive) return;
    const schema = this.schemas[type];
    const builder = new BufferOf(schema, data, this.ecs);
    sent.push({ type, data: builder.read() as never, from: this.id, to: options?.to });
    for (const [id, peer] of world.rooms as Map<string, Room>) {
      const fromServer = this.id === SERVER;
      if (fromServer === (id === SERVER) || !peer.alive) continue;
      if (fromServer && options?.to && !options.to.includes(id)) continue;
      for (const handler of peer.handlers.get(type) ?? []) {
        handler(builder.read(), fromServer ? undefined : { from: this.id });
      }
    }
  }
}

/** A message in the SDK's binary form. */
class BufferOf {
  private bytes: Uint8Array;
  constructor(
    private schema: Ecs.ISchema<unknown>,
    data: unknown,
    private ecs: typeof Ecs,
  ) {
    const buffer = new ReadWriteByteBuffer();
    schema.serialize(data, buffer);
    this.bytes = buffer.toCopiedBinary();
  }
  read() {
    const buffer = new ReadWriteByteBuffer(this.bytes);
    return this.schema.deserialize(buffer);
  }
}
let ReadWriteByteBuffer: typeof ByteBuffer.ReadWriteByteBuffer;

vi.mock('@dcl/sdk/ecs', () => vi.importActual('@dcl/ecs'));
vi.mock('@dcl/sdk/network', async () => {
  const ecs = await vi.importActual<typeof Ecs>('@dcl/ecs');
  return {
    registerMessages: (schemas: Record<string, Ecs.ISchema<unknown>>) => {
      const id = world.loading;
      const room = new Room(id, schemas, ecs);
      world.rooms.set(id, room);
      return room;
    },
  };
});
vi.mock('@dcl/sdk/server', () => ({
  Storage: {
    get: async (key: string) => {
      const { heldStorage } = world;
      if (heldStorage) await new Promise<void>(resolve => heldStorage.push(resolve));
      if (world.storageDown) throw new Error('storage is down');
      return JSON.parse(world.storage.get(key) ?? 'null');
    },
    set: async (key: string, value: unknown) => {
      const { heldStorage } = world;
      if (heldStorage) await new Promise<void>(resolve => heldStorage.push(resolve));
      if (world.storageDown) return false;
      world.storageWrites += 1;
      world.storage.set(key, JSON.stringify(value));
      return true;
    },
  },
}));
// The tests' `~system/*` modules are one stub file, so this mock is all of them.
vi.mock('~system/SignedFetch', async original => ({
  ...(await original<object>()),
  getRealm: async () => ({ realmInfo: { isPreview: world.preview, networkId: 1, baseUrl: '' } }),
  getSceneInformation: async () =>
    world.sceneInformationHangs ? new Promise(() => {}) : { urn: world.deployment },
  signedFetch: async ({ url, init }: { url: string; init?: { method: string } }) => {
    if (!url.endsWith('/scene-admin') || init) throw new Error(`unexpected request: ${url}`);
    world.adminReads += 1;
    const { admins, heldReads } = world;
    if (heldReads) await new Promise<void>(resolve => heldReads.push(resolve));
    if (!admins) return { ok: false, status: 503, body: 'unavailable' };
    const list = admins.map(admin => ({ name: 'Someone', admin, canBeRemoved: true }));
    return { ok: true, status: 200, body: JSON.stringify(list) };
  },
}));

const ALICE = `0x${'a'.repeat(40)}`;
const BOB = `0x${'b'.repeat(40)}`;
const VISITOR = `0x${'c'.repeat(40)}`;
const DEFAULT_URL = 'https://example.com/default.m3u8';
const SHOW_URL = 'https://example.com/show.m3u8';
const STREAM = 'livekit-video://current-stream';

type Peer = {
  engine: IEngine;
  screen: Entity;
  other: Entity;
  item: Entity;
  video(entity?: Entity): Ecs.PBVideoPlayer;
  visible(): boolean | undefined;
  room: Room;
  stop(): void;
};

/** A scene with two screens and one smart item, with the item's own modules loaded for `id`. */
async function load(id: string, settings: { videoControl?: object } = {}) {
  vi.resetModules();
  world.loading = id;
  // Each player's scene has its own events.
  vi.doMock('@dcl/asset-packs/dist/events', () => vi.importActual('../src/events'));
  const ecs = await vi.importActual<typeof Ecs>('@dcl/ecs');
  ({ ReadWriteByteBuffer } = await import('@dcl/ecs/dist/serialization/ByteBuffer'));
  const engine = ecs.Engine();
  const VideoPlayer = ecs.components.VideoPlayer(engine);
  const Visibility = ecs.components.VisibilityComponent(engine);
  const Sync = ecs.components.SyncComponents(engine);
  const Realm = ecs.components.RealmInfo(engine);
  for (const define of [
    ecs.components.GltfNodeModifiers,
    ecs.components.Material,
    ecs.components.NetworkEntity,
    ecs.components.NetworkParent,
    ecs.components.Transform,
    ecs.components.Tween,
  ]) {
    define(engine);
  }
  const inRoom = (isConnectedSceneRoom: boolean) =>
    Realm.createOrReplace(engine.RootEntity, {
      baseUrl: '',
      realmName: '',
      networkId: 1,
      commsAdapter: '',
      isPreview: false,
      isConnectedSceneRoom,
    });
  inRoom(true);
  const { createComponents, getComponents } = await import('../src/definitions');
  createComponents(engine);
  const { VideoScreen, Actions } = getComponents(engine);
  // The engine of an SDK with the multiplayer server has this check on every component.
  type Check = (change: object) => boolean;
  const checks = new Map<string, Check>();
  for (const component of engine.componentsIter()) {
    Object.assign(component, {
      validateBeforeChange: (...args: [Entity, Check] | [Check]) => {
        const [entity, check] = args.length === 1 ? ['every entity', args[0]] : args;
        checks.set(`${component.componentName}:${entity}`, check);
      },
    });
  }

  const [screen, other, item] = [engine.addEntity(), engine.addEntity(), engine.addEntity()];
  VideoPlayer.create(screen, { src: DEFAULT_URL, playing: true, volume: 1, loop: false });
  VideoScreen.create(screen, { defaultURL: DEFAULT_URL } as never);
  Sync.create(screen, { componentIds: [VideoPlayer.componentId, Visibility.componentId] });
  VideoPlayer.create(other, { src: '', playing: false });
  Actions.create(item, {
    id: 1,
    value: [{ name: 'Open', type: 'start_tween', jsonPayload: '{"x":1}' }],
  } as never);

  const { setAdminConfig } = await import('../packs/smart_items/assets/admin_toolkit/config');
  setAdminConfig(
    {
      videoControl: {
        isEnabled: true,
        disableVideoPlayersSound: false,
        videoPlayers: [
          { entity: screen, customName: 'A' },
          { entity: other, customName: 'B' },
        ],
        ...settings.videoControl,
      },
      textAnnouncementControl: { isEnabled: true },
      smartItemsControl: {
        isEnabled: true,
        smartItems: [{ entity: item, customName: 'Door', defaultAction: 'Open' }],
      },
    } as never,
    512 as Entity,
  );
  return {
    engine,
    screen,
    other,
    item,
    checks,
    inRoom,
    VideoPlayer,
    Sync,
    Visibility,
    video: (entity: Entity = screen) => VideoPlayer.get(entity) as Ecs.PBVideoPlayer,
    visible: () => Visibility.getOrNull(item)?.visible,
  };
}

const leavers = new Set<(address: string) => void>();
let peers: Peer[] = [];

async function startServer(settings?: Parameters<typeof load>[1]) {
  const scene = await load(SERVER, settings);
  const { startServer: start } = await import('../packs/smart_items/assets/admin_toolkit/server');
  const stop = start(scene.engine, {
    onLeaveScene: (cb: (address: string) => void) => leavers.add(cb),
  } as never);
  const server = { ...scene, stop, room: world.rooms.get(SERVER) as Room };
  peers.push(server);
  await run(0.1);
  return server;
}

async function join(id: string, settings?: Parameters<typeof load>[1]) {
  const scene = await load(id, settings);
  const client: typeof Client = await import('../packs/smart_items/assets/admin_toolkit/client');
  const events = await import('@dcl/asset-packs/dist/events');
  const played: unknown[] = [];
  events.getActionEvents(scene.item).on('Open', payload => void played.push(payload));
  // Runs when the server says that the list changed, and each time it answers a hello.
  const onAdminsChanged = vi.fn();
  const stop = client.startClient(scene.engine, onAdminsChanged);
  const player = {
    ...scene,
    client,
    played,
    onAdminsChanged,
    stop,
    room: world.rooms.get(id) as Room,
  };
  peers.push(player);
  await run(0.1);
  return player;
}

/** Runs every engine for `seconds`, in ticks of `step`. */
async function run(seconds: number, step = 0.1) {
  for (let t = 0; t < seconds - 1e-9; t += step) {
    for (const { engine } of peers) await engine.update(step);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function leave(player: Peer, id: string) {
  player.stop();
  peers = peers.filter(peer => peer !== player);
  world.rooms.delete(id);
  for (const cb of leavers) cb(id);
}

const sentBy = (id: string) => sent.filter(({ from }) => from === id).map(({ type }) => type);

beforeEach(() => {
  peers = [];
  leavers.clear();
  sent.length = 0;
  world.rooms.clear();
  world.preview = false;
  world.admins = [ALICE, BOB];
  world.adminReads = 0;
  world.heldReads = undefined;
  world.storage.clear();
  world.storageDown = false;
  world.storageWrites = 0;
  world.heldStorage = undefined;
  world.sceneInformationHangs = false;
  world.deployment = 'scene-1';
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('when an admin puts a video on a screen', () => {
  it('should show it to every player, through the server', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    alice.client.setScreen(alice.screen, { src: SHOW_URL, playing: true });
    await run(0.2);
    expect(visitor.video().src).toBe(SHOW_URL);
    expect(alice.video().src).toBe(SHOW_URL);
    expect(visitor.client.screenSource(visitor.screen)).toBe('video-url');
    // The other screen keeps what it showed.
    expect(visitor.video(visitor.other).src).toBe('');
  });

  it('should show nothing new, not even to that admin, before the server says so', async () => {
    const server = await startServer();
    const alice = await join(ALICE);
    server.room.alive = false;
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    await run(0.2);
    expect(alice.video().src).toBe(DEFAULT_URL);
  });

  it('should tell the panels which section put the stream on it, and forget it with another source', async () => {
    await startServer();
    const alice = await join(ALICE);
    const bob = await join(BOB);
    alice.client.setScreen(alice.screen, { src: STREAM, source: 'dcl-cast' });
    expect(bob.client.screenSource(bob.screen)).toBe('dcl-cast');
    alice.client.setScreen(alice.screen, { volume: 0.5 });
    expect(bob.client.screenSource(bob.screen)).toBe('dcl-cast');
    alice.client.setScreen(alice.screen, { src: STREAM, source: 'live' });
    expect(bob.client.screenSource(bob.screen)).toBe('live');
    alice.client.setScreen(alice.screen, { src: '' });
    expect(bob.client.screenSource(bob.screen)).toBeUndefined();
  });

  it('should change only what the admin changed', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    alice.client.setScreen(alice.screen, { playing: false });
    alice.client.setScreen(alice.screen, { volume: 0.3 });
    alice.client.setScreen(alice.screen, { loop: true });
    await run(0.2);
    expect(visitor.video()).toMatchObject({ src: DEFAULT_URL, playing: false, loop: true });
    expect(visitor.video().volume).toBeCloseTo(0.3);
  });

  it('should keep the volume between 0 and 1', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { volume: 7 });
    expect(alice.video().volume).toBe(1);
    alice.client.setScreen(alice.screen, { volume: Number.NaN });
    expect(alice.video().volume).toBe(1);
  });

  it('should mute every screen for everybody where the item disables the sound', async () => {
    const settings = { videoControl: { disableVideoPlayersSound: true } };
    const visitor = await join(VISITOR, settings);
    // Before any server is there too.
    expect(visitor.video().volume).toBe(0);
    await startServer(settings);
    const alice = await join(ALICE, settings);
    alice.client.setScreen(alice.screen, { volume: 0.2 });
    alice.client.setScreen(alice.screen, { src: SHOW_URL, playing: true });
    await run(3);
    visitor.VideoPlayer.getMutable(visitor.screen).volume = 1;
    await run(0.2);
    const late = await join(BOB, settings);
    for (const player of [visitor, alice, late]) {
      expect(player.video()).toMatchObject({ src: SHOW_URL, volume: 0 });
      expect(player.video(player.other).volume).toBe(0);
    }
  });

  it('should not touch a video that a visitor started, unless the admin pauses it', async () => {
    const visitor = await join(VISITOR);
    visitor.VideoPlayer.getMutable(visitor.other).playing = true;
    await startServer();
    const alice = await join(ALICE);
    await run(3);
    expect(visitor.client.serverStatus()).toBeUndefined();
    expect(visitor.video(visitor.other).playing).toBe(true);
    alice.client.setScreen(alice.other, { volume: 0.5 });
    expect(visitor.video(visitor.other)).toMatchObject({ playing: true, volume: 0.5 });
    // Published paused, and paused again: the press counts.
    alice.client.setScreen(alice.other, { playing: false });
    expect(visitor.video(visitor.other).playing).toBe(false);
  });

  it.each([
    ['an address that is not https', 'http://example.com/video.mp4'],
    ['another kind of address', 'javascript:alert(1)'],
    ['a very long address', `https://example.com/${'a'.repeat(3000)}`],
  ])('should refuse %s, and say so', async (_, src) => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src });
    expect(alice.client.screenSrc(alice.screen)).toBe(DEFAULT_URL);
    expect(alice.client.serverStatus()?.text).toBe("This video URL can't be used.");
    await run(7);
    expect(alice.client.serverStatus()?.text).toBeUndefined();
  });

  it("should refuse a screen that isn't in the settings, or with the video tab off", async () => {
    await startServer({ videoControl: { isEnabled: false } });
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(DEFAULT_URL);
    alice.client.setScreen(9999 as Entity, { src: SHOW_URL });
    expect(alice.client.serverStatus()?.text).toContain("isn't in the Admin Tools settings");
  });
});

describe('when someone who is not an admin asks for a change', () => {
  it('should do nothing, and tell only them', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    visitor.client.setScreen(visitor.screen, { src: SHOW_URL });
    visitor.client.announce('Free stuff', 'Mallory');
    visitor.client.setVisible(visitor.item, false);
    visitor.client.playAction(visitor.item, 'Open');
    await run(0.2);
    for (const player of [alice, visitor]) {
      expect(player.video().src).toBe(DEFAULT_URL);
      expect(player.client.currentAnnouncement()).toBeUndefined();
      expect(player.visible()).toBeUndefined();
      expect(player.played).toEqual([]);
    }
    expect(visitor.client.serverStatus()?.text).toBe('Only admins of this scene can do this.');
    expect(alice.client.serverStatus()?.text).toBeUndefined();
    const refusals = sent.filter(({ type }) => type === 'adminTools:refused');
    expect(refusals).toHaveLength(4);
    expect(refusals.every(({ to }) => to?.length === 1 && to[0] === VISITOR)).toBe(true);
  });

  it('should know an admin whatever the case of their address', async () => {
    world.admins = [ALICE.toUpperCase().replace('0X', '0x')];
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
  });

  it('should know an admin whose explorer writes their address in another case', async () => {
    const mixedCase = `0x${'A'.repeat(20)}${'a'.repeat(20)}`;
    await startServer();
    const alice = await join(mixedCase);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
  });

  it('should let everybody change things in a local preview, which has no admin list', async () => {
    world.preview = true;
    await startServer();
    const visitor = await join(VISITOR);
    visitor.client.setScreen(visitor.screen, { src: SHOW_URL });
    expect(visitor.client.screenSrc(visitor.screen)).toBe(SHOW_URL);
    await run(12);
    expect(world.adminReads).toBe(0);
  });
});

describe("when the scene's admins change", () => {
  it('should read the list every 5 seconds', async () => {
    await startServer();
    const before = world.adminReads;
    await run(20);
    expect(world.adminReads - before).toBe(4);
  });

  it('should take the changes of a new admin, and tell them and the other admins', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    const bystander = await join(`0x${'d'.repeat(40)}`);
    for (const player of [alice, visitor, bystander]) player.onAdminsChanged.mockClear();
    world.admins = [ALICE, BOB, VISITOR];
    await run(6);
    expect(visitor.onAdminsChanged).toHaveBeenCalledTimes(1);
    expect(alice.onAdminsChanged).toHaveBeenCalledTimes(1);
    expect(bystander.onAdminsChanged).not.toHaveBeenCalled();
    visitor.client.setScreen(visitor.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
  });

  it('should refuse a removed admin, and tell them', async () => {
    await startServer();
    const alice = await join(ALICE);
    const bob = await join(BOB);
    bob.onAdminsChanged.mockClear();
    world.admins = [ALICE];
    await run(6);
    expect(bob.onAdminsChanged).toHaveBeenCalledTimes(1);
    bob.client.setScreen(bob.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(DEFAULT_URL);
  });

  it('should read the list at once when an admin edits it, and not for anyone else', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    const before = world.adminReads;
    visitor.client.reportAdminsEdited();
    await run(0.1);
    expect(world.adminReads).toBe(before);
    alice.client.reportAdminsEdited();
    await run(1.2);
    expect(world.adminReads).toBe(before + 1);
  });

  it('should keep the last list for 5 minutes while the gatekeeper is down, then refuse everybody', async () => {
    await startServer();
    const alice = await join(ALICE);
    world.admins = undefined;
    await run(290, 1);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
    await run(20, 1);
    alice.client.setScreen(alice.screen, { src: '' });
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
    expect(alice.client.serverStatus()?.text).toContain("can't be checked");
  });

  it('should give up a read that never ends, and read again', async () => {
    await startServer();
    const visitor = await join(VISITOR);
    world.heldReads = [];
    await run(6, 0.5);
    expect(world.heldReads).toHaveLength(1);
    world.heldReads = undefined;
    world.admins = [ALICE, VISITOR];
    await run(26, 0.5);
    visitor.client.setScreen(visitor.screen, { src: SHOW_URL });
    expect(visitor.client.screenSrc(visitor.screen)).toBe(SHOW_URL);
  });

  it('should read again after a read that started before the edit', async () => {
    await startServer();
    const alice = await join(ALICE);
    const bob = await join(BOB);
    // A read starts while Bob is an admin, and is slow. Alice removes Bob meanwhile.
    const held = (world.heldReads = []) as (() => void)[];
    await run(6, 0.5);
    world.heldReads = undefined;
    world.admins = [ALICE];
    alice.client.reportAdminsEdited();
    await run(0.2);
    for (const answer of held) answer();
    await run(0.3);
    bob.client.setScreen(bob.screen, { src: SHOW_URL });
    expect(bob.client.screenSrc(bob.screen)).toBe(DEFAULT_URL);
  });

  it('should drop the late answer of a read that was given up', async () => {
    await startServer();
    const bob = await join(BOB);
    const held = (world.heldReads = []) as (() => void)[];
    await run(6, 0.5);
    world.heldReads = undefined;
    world.admins = [ALICE];
    await run(26, 0.5);
    for (const answer of held) answer();
    await run(0.2);
    bob.client.setScreen(bob.screen, { src: SHOW_URL });
    expect(bob.client.screenSrc(bob.screen)).toBe(DEFAULT_URL);
  });

  it('should still remove an admin whose client never stops asking for a read', async () => {
    await startServer();
    const bob = await join(BOB);
    world.admins = [ALICE];
    // Each read takes longer than the time between two messages.
    for (let i = 0; i < 40; i++) {
      const held = (world.heldReads = []) as (() => void)[];
      await bob.room.send('adminTools:adminsEdited', {} as never);
      await run(0.1);
      setTimeout(() => held.forEach(answer => answer()), 0);
    }
    world.heldReads = undefined;
    bob.client.setScreen(bob.screen, { src: SHOW_URL });
    expect(bob.client.screenSrc(bob.screen)).toBe(DEFAULT_URL);
  });

  it('should read the list once a second at most, however often an admin asks', async () => {
    await startServer();
    const alice = await join(ALICE);
    const before = world.adminReads;
    for (let i = 0; i < 40; i++) {
      alice.client.reportAdminsEdited();
      await run(0.1);
    }
    expect(world.adminReads - before).toBeGreaterThanOrEqual(3);
    expect(world.adminReads - before).toBeLessThanOrEqual(5);
  });

  it('should have a player read the list each time the server answers', async () => {
    const visitor = await join(VISITOR);
    expect(visitor.onAdminsChanged).not.toHaveBeenCalled();
    await startServer();
    await run(3);
    expect(visitor.onAdminsChanged).toHaveBeenCalledTimes(1);
  });

  it('should refuse everybody until the list was read once', async () => {
    world.admins = undefined;
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(DEFAULT_URL);
    world.admins = [ALICE];
    await run(6);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
  });
});

describe('when a player arrives', () => {
  it('should get what is showing from the server, with no admin left in the scene', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: STREAM, source: 'dcl-cast' });
    alice.client.setScreen(alice.screen, { volume: 0.5 });
    alice.client.announce('Welcome', 'Alice');
    alice.client.setVisible(alice.item, false);
    await run(0.2);
    leave(alice, ALICE);

    const visitor = await join(VISITOR);
    await run(0.2);
    expect(visitor.video()).toMatchObject({ src: STREAM, playing: true, volume: 0.5 });
    expect(visitor.client.screenSource(visitor.screen)).toBe('dcl-cast');
    expect(visitor.client.currentAnnouncement()).toMatchObject({
      text: 'Welcome',
      author: 'Alice',
    });
    expect(visitor.visible()).toBe(false);
  });

  it('should ask only the server, and send nothing else, even as an admin', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    alice.client.announce('Welcome', 'Alice');
    const visitor = await join(VISITOR);
    // A second admin, whose scene loads with the published video.
    const bob = await join(BOB);
    expect(bob.client.screenSrc(bob.screen)).toBe(SHOW_URL);
    await run(10);
    expect(sentBy(BOB)).toEqual(['adminTools:hello']);
    expect(sentBy(VISITOR)).toEqual(['adminTools:hello']);
    for (const player of [alice, visitor, bob]) {
      expect(player.video().src).toBe(SHOW_URL);
      expect(player.client.currentAnnouncement()?.text).toBe('Welcome');
    }
  });

  it('should answer only the player who asked', async () => {
    await startServer();
    await join(ALICE);
    sent.length = 0;
    await join(VISITOR);
    const answers = sent.filter(({ from }) => from === SERVER);
    expect(answers.length).toBeGreaterThan(0);
    expect(answers.every(({ to }) => to?.length === 1 && to[0] === VISITOR)).toBe(true);
  });

  it('should answer one player at most twice a second', async () => {
    await startServer();
    const visitor = await join(VISITOR);
    await run(1);
    sent.length = 0;
    for (let i = 0; i < 20; i++) await visitor.room.send('adminTools:hello', {} as never);
    expect(sent.filter(({ type }) => type === 'adminTools:welcome')).toHaveLength(1);
  });
});

describe('when something else writes a screen in a player scene', () => {
  it('should put back what the server says', async () => {
    await startServer();
    const visitor = await join(VISITOR);
    visitor.VideoPlayer.getMutable(visitor.screen).src = 'https://example.com/other.mp4';
    await run(0.2);
    expect(visitor.video().src).toBe(DEFAULT_URL);
  });

  it('should stop the SDK from syncing the screen, on the server and for players', async () => {
    const server = await startServer();
    const visitor = await join(VISITOR);
    for (const { Sync, Visibility, screen } of [server, visitor]) {
      expect(Sync.get(screen).componentIds).toEqual([Visibility.componentId]);
    }
    // The SDK sends a new player every component the server has, synced or not.
    expect(server.VideoPlayer.has(server.screen)).toBe(false);
    expect(visitor.VideoPlayer.has(visitor.screen)).toBe(true);
    const own = { componentIds: [server.Visibility.componentId] };
    const check = (name: string, change: object) =>
      server.checks.get(`${name}:${server.screen}`)!(change);
    expect(check('core::VideoPlayer', { newValue: { src: SHOW_URL }, senderAddress: ALICE })).toBe(
      false,
    );
    for (const name of [
      // The material puts the video on the screen's mesh.
      'core::GltfNodeModifiers',
      'core::Material',
      // A visitor must not hide or move the screen for everybody either.
      'core::VisibilityComponent',
      'core::Transform',
      'core::Tween',
      'core-schema::Network-Entity',
      'core-schema::Network-Parent',
    ]) {
      expect(check(name, { newValue: {}, senderAddress: VISITOR })).toBe(false);
      expect(server.checks.has(`${name}:${server.other}`)).toBe(true);
      expect(server.checks.has(`${name}:${server.item}`)).toBe(false);
    }
    // The scene's own components on a screen stay as the scene syncs them.
    expect(server.checks.has(`asset-packs::Actions:${server.screen}`)).toBe(false);
    expect(check('core-schema::Sync-Components', { currentValue: own, newValue: own })).toBe(true);
    const withVideo = {
      componentIds: [...own.componentIds, server.VideoPlayer.componentId],
    };
    expect(check('core-schema::Sync-Components', { currentValue: own, newValue: withVideo })).toBe(
      false,
    );
  });
});

describe("when a visitor gives an entity of their own a screen's network id", () => {
  it('should refuse it, and leave the network ids of other entities to the scene', async () => {
    const server = await startServer();
    const { NetworkEntity } = (await vi.importActual<typeof Ecs>('@dcl/ecs')).components;
    const Network = NetworkEntity(server.engine);
    const id = (entityId: number, networkId = 0) => ({ networkId, entityId: entityId as Entity });
    Network.create(server.screen, id(7));
    const own = server.engine.addEntity();
    const check = (entity: Entity, newValue?: object) =>
      server.checks.get('core-schema::Network-Entity:every entity')!({
        entity,
        newValue,
        senderAddress: VISITOR,
      });
    expect(check(own, id(7))).toBe(false);
    expect(check(own, id(7, 99))).toBe(true);
    expect(check(own, id(8))).toBe(true);
    // The SDK asks this with no value before a player's scene deletes an entity of its own.
    expect(check(own, undefined)).toBe(true);
    // A listed screen that is on the network only later is guarded too.
    Network.create(server.other, id(8));
    expect(check(own, id(8))).toBe(false);
  });
});

describe('when an admin restarts a video', () => {
  it('should pause every player before it plays from the start, and not seek again later', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    alice.client.setScreen(alice.screen, { restart: true });
    expect(visitor.video()).toMatchObject({ playing: false, position: -1 });
    // A change of the volume leaves it under way.
    alice.client.setScreen(alice.screen, { volume: 0.5 });
    expect(visitor.video()).toMatchObject({ playing: false, position: -1, volume: 0.5 });
    await run(0.5);
    expect(visitor.video()).toMatchObject({ playing: true, position: 0 });
    alice.client.setScreen(alice.screen, { playing: false });
    expect(visitor.video().playing).toBe(false);
    expect(visitor.video().position).toBeUndefined();
  });

  it('should drop the restart when the admin pauses or changes the video', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { restart: true });
    alice.client.setScreen(alice.screen, { playing: false });
    await run(1);
    expect(alice.video().playing).toBe(false);
  });

  it('should show a player who arrives a playing screen', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { playing: false });
    alice.client.setScreen(alice.screen, { restart: true });
    const visitor = await join(VISITOR);
    expect(visitor.video().playing).toBe(true);
    expect(visitor.video().position).toBeUndefined();
  });
});

describe('when an admin sends an announcement', () => {
  it('should show it to everybody, cut to 90 characters, until an admin clears it', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    alice.client.announce('x'.repeat(200), 'Alice');
    expect(visitor.client.currentAnnouncement()?.text).toHaveLength(90);
    alice.client.clearAnnouncement();
    expect(visitor.client.currentAnnouncement()).toBeUndefined();
  });

  it('should give each one its own id, so closing one does not close the next', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.announce('Hello', 'Alice');
    const first = alice.client.currentAnnouncement()!.id;
    alice.client.announce('Hello', 'Alice');
    expect(alice.client.currentAnnouncement()!.id).not.toBe(first);
  });
});

describe('when an admin uses a smart item', () => {
  it('should play the action once, in the scene of that admin', async () => {
    await startServer();
    const alice = await join(ALICE);
    const bob = await join(BOB);
    alice.client.playAction(alice.item, 'Open');
    expect(alice.played).toEqual([{ x: 1 }]);
    expect(bob.played).toEqual([]);
  });

  it("should refuse an action or an item that isn't in the settings", async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.playAction(alice.item, 'Explode');
    alice.client.playAction(alice.screen, 'Open');
    alice.client.setVisible(alice.screen, false);
    expect(alice.played).toEqual([]);
    expect(alice.Visibility.getOrNull(alice.screen)).toBeNull();
    expect(alice.client.serverStatus()?.text).toContain("isn't in the Admin Tools settings");
  });

  it('should hide and show it for everybody', async () => {
    await startServer();
    const alice = await join(ALICE);
    const visitor = await join(VISITOR);
    alice.client.setVisible(alice.item, false);
    expect(visitor.visible()).toBe(false);
    alice.client.setVisible(alice.item, true);
    expect(visitor.visible()).toBe(true);
  });

  it('should leave the visibility that the SDK syncs to the SDK when a player arrives', async () => {
    const server = await startServer();
    server.Sync.create(server.item, { componentIds: [server.Visibility.componentId] });
    const alice = await join(ALICE);
    alice.client.setVisible(alice.item, false);
    expect(server.visible()).toBe(false);
    sent.length = 0;
    await join(VISITOR);
    expect(sent.some(({ type }) => type === 'adminTools:visible')).toBe(false);
  });
});

describe('when the server is not there', () => {
  it('should say so for as long as it takes, and connect by itself when the server is up', async () => {
    const alice = await join(ALICE);
    await run(65, 0.5);
    expect(alice.client.serverStatus()).toMatchObject({
      tone: 'pending',
      text: "Waiting for the scene's server to start (1:05)",
    });
    await run(120, 0.5);
    expect(alice.client.serverStatus()).toMatchObject({ tone: 'error' });
    expect(alice.client.serverStatus()?.text).toContain("isn't answering (3:05)");
    // The screens show what the scene was published with.
    expect(alice.video().src).toBe(DEFAULT_URL);
    expect(new Set(sentBy(ALICE))).toEqual(new Set(['adminTools:hello']));

    await startServer();
    await run(2.5);
    expect(alice.client.serverStatus()).toEqual({
      tone: 'success',
      text: "Connected to the scene's server",
    });
    await run(7);
    expect(alice.client.serverStatus()).toBeUndefined();
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
  });

  it('should say that a press was not done, and not do it later', async () => {
    const alice = await join(ALICE);
    expect(alice.client.setScreen(alice.screen, { src: SHOW_URL })).toBe(false);
    expect(alice.client.serverStatus()).toMatchObject({ tone: 'error' });
    expect(alice.client.serverStatus()?.text).toContain('Not done');
    await run(7);
    expect(alice.client.serverStatus()?.text).toContain('Waiting');
    await startServer();
    await run(3);
    expect(alice.client.screenSrc(alice.screen)).toBe(DEFAULT_URL);
    expect(alice.client.setScreen(alice.screen, { src: SHOW_URL })).toBe(true);
  });

  it("should say when the player is not in the scene's room, and recover", async () => {
    const alice = await join(ALICE);
    alice.room.ready = false;
    alice.inRoom(false);
    await run(10, 0.5);
    expect(alice.client.serverStatus()).toMatchObject({ tone: 'pending' });
    await run(10, 0.5);
    expect(alice.client.serverStatus()).toMatchObject({ tone: 'error' });
    expect(alice.client.serverStatus()?.text).toContain("Can't connect to this scene's room");
    await startServer();
    alice.inRoom(true);
    alice.room.ready = true;
    await run(10);
    expect(alice.client.serverStatus()).toBeUndefined();
  });

  it('should ask nothing while the room is not ready, and ask again when it is back', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.room.ready = false;
    for (const listener of alice.room.readyListeners) listener(false);
    sent.length = 0;
    await run(5);
    expect(sentBy(ALICE)).toEqual([]);
    expect(alice.client.serverStatus()?.text).toContain('Reconnecting');
    alice.room.ready = true;
    await run(3);
    expect(sentBy(ALICE)).toEqual(['adminTools:hello']);
    expect(alice.client.serverStatus()).toMatchObject({ tone: 'success' });
  });

  it('should notice a server that stops when a request gets no answer', async () => {
    const server = await startServer();
    const alice = await join(ALICE);
    server.room.alive = false;
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    await run(7);
    expect(alice.client.serverStatus()?.text).toContain('Reconnecting');
  });
});

describe('when the server starts again', () => {
  async function restart(server: Peer) {
    server.stop();
    peers = peers.filter(peer => peer !== server);
    world.rooms.delete(SERVER);
    return startServer();
  }

  it('should show what the admins left on the screens, to who arrives and to who stayed', async () => {
    const server = await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: STREAM, source: 'live' });
    alice.client.setScreen(alice.screen, { volume: 0.5 });
    await run(2);
    // Several changes in a row are one write.
    expect(world.storageWrites).toBe(1);
    await restart(server);
    await run(0.3);
    expect(alice.client.screenSource(alice.screen)).toBe('live');
    expect(alice.client.serverStatus()?.text).toBeUndefined();
    const visitor = await join(VISITOR);
    expect(visitor.video()).toMatchObject({ src: STREAM, volume: 0.5 });
  });

  it('should drop, for who stayed, what the server does not store', async () => {
    const server = await startServer();
    const alice = await join(ALICE);
    alice.client.announce('Welcome', 'Alice');
    alice.client.setVisible(alice.item, false);
    const visitor = await join(VISITOR);
    expect(visitor.visible()).toBe(false);
    await restart(server);
    await run(0.3);
    expect(alice.client.currentAnnouncement()).toBeUndefined();
    expect(alice.visible()).toBe(true);
    expect(visitor.visible()).toBe(true);
  });

  it('should keep an item hidden when only the connection of the player dropped', async () => {
    await startServer();
    const alice = await join(ALICE);
    alice.client.setVisible(alice.item, false);
    for (const listener of alice.room.readyListeners) listener(false);
    await run(3);
    expect(alice.client.serverStatus()).toMatchObject({ tone: 'success' });
    expect(alice.visible()).toBe(false);
  });

  it('should go back to the published video, for who stayed, when the change was not stored', async () => {
    const server = await startServer();
    const alice = await join(ALICE);
    world.storageDown = true;
    alice.client.setScreen(alice.screen, { src: SHOW_URL, playing: false, volume: 0.5 });
    await run(2);
    world.storageDown = false;
    await restart(server);
    await run(0.3);
    expect(alice.video()).toMatchObject({ src: DEFAULT_URL, playing: true, volume: 1 });
  });

  it('should show the published videos in another deployment of the scene', async () => {
    const server = await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    await run(2);
    world.deployment = 'scene-2';
    await restart(server);
    const visitor = await join(VISITOR);
    expect(visitor.video().src).toBe(DEFAULT_URL);
  });

  it('should write nothing that no admin changed', async () => {
    await startServer();
    await join(ALICE);
    await run(10);
    expect(world.storageWrites).toBe(0);
  });

  it('should serve with the storage down, and not write over what it could not read', async () => {
    let server = await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    await run(2);
    world.storageDown = true;
    server = (await restart(server)) as typeof server;
    await run(0.3);
    alice.client.setScreen(alice.other, { src: STREAM, source: 'live' });
    expect(alice.client.screenSrc(alice.other)).toBe(STREAM);
    world.storageDown = false;
    await run(5);
    // The screen that no admin touched since the start gets its stored video; the other keeps its own.
    expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
    expect(alice.client.screenSrc(alice.other)).toBe(STREAM);
    const stored = JSON.parse(world.storage.get('admin-tools:screens')!);
    expect(stored.screens).toHaveLength(2);
    expect(stored.screens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entity: alice.screen, src: SHOW_URL }),
        expect.objectContaining({ entity: alice.other, src: STREAM }),
      ]),
    );
  });

  it('should keep the stored video when only the volume changes before the storage answers', async () => {
    let server = await startServer();
    const alice = await join(ALICE);
    alice.client.setScreen(alice.screen, { src: SHOW_URL, playing: true });
    await run(2);
    world.storageDown = true;
    server = (await restart(server)) as typeof server;
    await run(0.3);
    alice.client.setScreen(alice.screen, { volume: 0.5 });
    // Longer than all the first reads: nothing is written over a record that nobody read.
    await run(60, 0.5);
    world.storageDown = false;
    await run(20, 0.5);
    expect(alice.video()).toMatchObject({ src: SHOW_URL, volume: 0.5 });
    const stored = JSON.parse(world.storage.get('admin-tools:screens')!);
    expect(stored.screens).toEqual([
      { entity: alice.screen, src: SHOW_URL, playing: true, volume: 0.5 },
    ]);
  });

  it.each(['the storage', 'the runtime'])(
    'should read the stored screens again when %s never answers',
    async which => {
      const server = await startServer();
      const alice = await join(ALICE);
      alice.client.setScreen(alice.screen, { src: SHOW_URL });
      await run(2);
      if (which === 'the storage') world.heldStorage = [];
      else world.sceneInformationHangs = true;
      await restart(server);
      await run(12, 0.5);
      // The server answers meanwhile, with what the scene was published with.
      expect(alice.client.screenSrc(alice.screen)).toBe(DEFAULT_URL);
      world.heldStorage = undefined;
      world.sceneInformationHangs = false;
      await run(15, 0.5);
      expect(alice.client.screenSrc(alice.screen)).toBe(SHOW_URL);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('could not be read'),
        expect.objectContaining({ message: 'no answer after 20 seconds' }),
      );
    },
  );

  it('should write again when a write never ends, and once more if it lands later', async () => {
    await startServer();
    const alice = await join(ALICE);
    const storedSrc = () =>
      JSON.parse(world.storage.get('admin-tools:screens') ?? 'null')?.screens[0].src;
    const held = (world.heldStorage = []) as (() => void)[];
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    await run(3, 0.5);
    expect(held).toHaveLength(1);
    world.heldStorage = undefined;
    alice.client.setScreen(alice.screen, { src: STREAM, source: 'live' });
    await run(30, 0.5);
    expect(storedSrc()).toBe(STREAM);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('could not be stored'),
      expect.objectContaining({ message: 'no answer after 20 seconds' }),
    );
    for (const land of held) land();
    await run(0.1);
    expect(storedSrc()).toBe(SHOW_URL);
    await run(3, 0.5);
    expect(storedSrc()).toBe(STREAM);
    const writes = world.storageWrites;
    await run(30, 0.5);
    expect(world.storageWrites).toBe(writes);
  });

  it('should write again after a write that failed', async () => {
    await startServer();
    const alice = await join(ALICE);
    world.storageDown = true;
    alice.client.setScreen(alice.screen, { src: SHOW_URL });
    await run(3);
    expect(world.storage.size).toBe(0);
    world.storageDown = false;
    await run(6);
    expect(world.storage.size).toBe(1);
  });
});
