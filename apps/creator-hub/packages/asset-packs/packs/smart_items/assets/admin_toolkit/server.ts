import { SyncComponents, VisibilityComponent } from '@dcl/sdk/ecs';
import type { Entity, IEngine } from '@dcl/sdk/ecs';
import type players from '@dcl/sdk/players';
import { Storage } from '@dcl/sdk/server';
import { getSceneInformation } from '~system/Runtime';
import { getAdminConfig } from './config';
import { getSceneAdmins, isPreview, loadRealm } from './gatekeeper';
import { room, type MessageName, type MessageOf } from './messages';
import {
  CAST_SRC_PREFIX,
  isVideoUrl,
  parseRoomSource,
  publishedScreens,
  stopSyncingPlayers,
  videoPlayers,
  type Screen,
} from './screens';
import { itemActions } from './smartItems';

// The half of the Admin Tools that runs on the scene's multiplayer server. It holds what the
// screens show, the announcement and the hidden smart items. Players ask it for that when they
// arrive. Admins ask it for changes: it checks who sent each one against the scene's admin list,
// which it reads again every few seconds, and tells every player what changed.

/** The admin list is read this often. */
const ADMINS_READ_SECONDS = 5;
/** A read with no answer after this long is given up. */
const ADMINS_READ_TIMEOUT_SECONDS = 20;
/** While the list can't be read, the last one counts for this long. After that nobody is an admin. */
const ADMINS_KEPT_SECONDS = 300;
/** The server answers after this long even if its storage does not. */
const STORAGE_WAIT_SECONDS = 10;
/** The waits before each new read of the storage, after one that failed. */
const STORAGE_READ_RETRY_SECONDS = [2, 4, 8, 16];
/** A change is stored this long after it, so several in a row are one write. */
const STORAGE_WRITE_DELAY_SECONDS = 1;
const STORAGE_WRITE_RETRY_SECONDS = 5;
/** One player's hellos are answered this far apart at least. */
const HELLO_SECONDS = 0.5;

const SCREENS_RECORD = 'admin-tools:screens';
const ANNOUNCEMENT_MAX = 90;
const AUTHOR_MAX = 64;
const SRC_MAX = 2048;

type Stored = { deployment: string; screens: (Screen & { entity: number })[] };

/** What an admin may put on a screen: nothing, a video URL, or the scene's own stream. */
const isAllowedSrc = (src: string) =>
  src.length <= SRC_MAX && (src === '' || isVideoUrl(src) || src.startsWith(CAST_SRC_PREFIX));

/** Starts the server's half. Returns what stops it. */
export function startServer(engine: IEngine, playersHelper: typeof players): () => void {
  const config = getAdminConfig();
  const VideoPlayer = videoPlayers(engine);
  const Sync = engine.getComponent(SyncComponents.componentId) as typeof SyncComponents;
  const Visibility = engine.getComponent(
    VisibilityComponent.componentId,
  ) as typeof VisibilityComponent;

  let clock = 0;
  let stopped = false;

  // ── What everybody sees ──────────────────────────────────────────────────────

  const screens = publishedScreens(engine);
  let announcement = { id: '', text: '', author: '' };
  let announcements = 0;
  // The smart items an admin hid or showed, where the SDK does not sync their visibility itself.
  const visibility = new Map<Entity, boolean>();

  // A player's scene must not write what a screen shows past the messages below.
  stopSyncingPlayers(engine, screens.keys());
  for (const entity of screens.keys()) {
    VideoPlayer.validateBeforeChange(entity, () => false);
    // Every player's scene also takes the VideoPlayer out of its own list, so an equal list passes.
    Sync.validateBeforeChange(
      entity,
      ({ currentValue, newValue }) =>
        JSON.stringify(currentValue?.componentIds) === JSON.stringify(newValue?.componentIds),
    );
  }

  const sendScreen = (entity: Entity, restart: boolean, to?: string[]) => {
    const screen = screens.get(entity)!;
    void room.send(
      'adminTools:screen',
      {
        entity,
        src: screen.src,
        source: screen.source,
        playing: screen.playing,
        volume: screen.volume,
        loop: screen.loop,
        restart,
      },
      to && { to },
    );
  };

  // ── Who is an admin ──────────────────────────────────────────────────────────

  let admins: Set<string> | undefined;
  let adminsReadAt = 0;
  let nextAdminsRead = 0;
  let reading: { since: number } | undefined;

  async function readAdmins() {
    const read = (reading = { since: clock });
    nextAdminsRead = clock + ADMINS_READ_SECONDS;
    const [error, list] = await getSceneAdmins();
    // A read that was given up, and another one took over.
    if (stopped || reading !== read) return;
    reading = undefined;
    if (error !== null) {
      console.error('[admin-tools] the admin list could not be read:', error);
      return;
    }
    const before = admins;
    const now = new Set(list.map(({ admin }) => admin.toLowerCase()));
    admins = now;
    adminsReadAt = clock;
    if (!before || (before.size === now.size && [...now].every(address => before.has(address)))) {
      return;
    }
    const to = [...new Set([...before, ...now])].flatMap(address => present.get(address)?.id ?? []);
    if (to.length) void room.send('adminTools:adminsChanged', {}, { to });
  }

  /** Why the server does nothing for `sender`; nothing for an admin. */
  function refusal(sender: string): string | undefined {
    if (!serving) return 'The server is starting. Try again.';
    if (isPreview()) return undefined;
    if (!admins || clock - adminsReadAt > ADMINS_KEPT_SECONDS) {
      return "The scene's admins can't be checked now. Try again.";
    }
    return admins.has(sender.toLowerCase()) ? undefined : 'Only admins of this scene can do this.';
  }

  // ── Storage: what the screens show, for when this server stops and starts again ──

  let serving = false;
  let deployment = '';
  // Screens an admin changed since the start: newer than what the storage holds.
  const changed = new Set<Entity>();
  let reads = 0;
  let nextStorageRead: number | undefined;
  let restored = false;
  let nextWrite: number | undefined;
  let writing = false;

  function serve() {
    if (serving) return;
    serving = true;
    void room.send('adminTools:started', {});
  }

  async function restore() {
    nextStorageRead = undefined;
    reads += 1;
    try {
      deployment ||= (await getSceneInformation({})).urn;
      const stored = await Storage.get<Stored>(SCREENS_RECORD);
      if (stopped) return;
      // An entity's number names another thing in another deployment.
      const list = stored?.deployment === deployment ? stored.screens : [];
      for (const { entity: id, src, source, playing, volume, loop } of list) {
        const entity = id as Entity;
        if (!screens.has(entity) || changed.has(entity)) continue;
        screens.set(entity, { src, source: parseRoomSource(source), playing, volume, loop });
        if (serving) sendScreen(entity, false);
      }
      restored = true;
    } catch (error) {
      console.error('[admin-tools] the stored screens could not be read:', error);
      const wait = STORAGE_READ_RETRY_SECONDS[reads - 1];
      if (wait === undefined) restored = !!deployment;
      else nextStorageRead = clock + wait;
    }
    serve();
  }

  async function store() {
    nextWrite = undefined;
    writing = true;
    const list = [...screens].map(([entity, screen]) => ({ entity: entity as number, ...screen }));
    let stored = false;
    try {
      stored = await Storage.set<Stored>(SCREENS_RECORD, { deployment, screens: list });
    } catch (error) {
      console.error('[admin-tools] the screens could not be stored:', error);
    }
    writing = false;
    // A newer change is already waiting for its own write.
    if (!stored) nextWrite ??= clock + STORAGE_WRITE_RETRY_SECONDS;
  }

  // ── Players ──────────────────────────────────────────────────────────────────

  // Who said hello: the address as the network writes it, by the address in lower case.
  const present = new Map<string, { id: string; at: number }>();
  playersHelper.onLeaveScene(address => present.delete(address.toLowerCase()));

  const unsubscribe = [
    room.onMessage('adminTools:hello', (_, context) => {
      if (!context || !serving) return;
      const id = context.from;
      const last = present.get(id.toLowerCase());
      if (last && clock - last.at < HELLO_SECONDS) return;
      present.set(id.toLowerCase(), { id, at: clock });
      const to = [id];
      for (const entity of screens.keys()) sendScreen(entity, false, to);
      for (const [entity, visible] of visibility) {
        void room.send('adminTools:visible', { entity, visible }, { to });
      }
      void room.send('adminTools:announcement', announcement, { to });
      void room.send('adminTools:welcome', {}, { to });
    }),
  ];

  /** Runs `change` for a message of an admin. It returns why it did nothing, if it did nothing. */
  function onAdmin<K extends MessageName>(
    type: K,
    change: (data: MessageOf<K>, from: string) => string | void,
  ) {
    unsubscribe.push(
      room.onMessage(type, (data, context) => {
        if (!context) return;
        const reason = refusal(context.from) ?? change(data as MessageOf<K>, context.from);
        if (reason) void room.send('adminTools:refused', { reason }, { to: [context.from] });
      }),
    );
  }

  onAdmin('adminTools:setScreen', ({ entity, src, source, playing, volume, loop, restart }) => {
    const screen = screens.get(entity);
    if (!config.videoControl.isEnabled || !screen) {
      return "This screen isn't in the Admin Tools settings.";
    }
    if (src !== undefined && !isAllowedSrc(src)) return "This video URL can't be used.";
    const level = config.videoControl.disableVideoPlayersSound ? undefined : volume;
    screens.set(entity, {
      src: src ?? screen.src,
      // A change of `src` says which section made it; any other change keeps it.
      source: src === undefined ? screen.source : parseRoomSource(source),
      playing: restart ? true : (playing ?? screen.playing),
      volume:
        level === undefined || !Number.isFinite(level)
          ? screen.volume
          : Math.min(1, Math.max(0, level)),
      loop: loop ?? screen.loop,
    });
    changed.add(entity);
    nextWrite = clock + STORAGE_WRITE_DELAY_SECONDS;
    sendScreen(entity, !!restart);
  });

  onAdmin('adminTools:announce', ({ text, author }) => {
    if (!config.textAnnouncementControl.isEnabled) {
      return 'Announcements are off in the Admin Tools settings.';
    }
    announcement = text
      ? {
          id: `${Date.now()}-${++announcements}`,
          text: text.slice(0, ANNOUNCEMENT_MAX),
          author: author.slice(0, AUTHOR_MAX),
        }
      : { id: '', text: '', author: '' };
    void room.send('adminTools:announcement', announcement);
  });

  const isListedItem = (entity: Entity) =>
    config.smartItemsControl.isEnabled &&
    (config.smartItemsControl.smartItems ?? []).some(item => item.entity === entity);

  // The action runs once, in the scene of the admin who asked. What it changes reaches the other
  // players through the item's own synced components.
  onAdmin('adminTools:playAction', ({ entity, action }, from) => {
    if (!isListedItem(entity) || !itemActions(engine, entity).some(({ name }) => name === action)) {
      return "This action isn't in the Admin Tools settings.";
    }
    void room.send('adminTools:runAction', { entity, action }, { to: [from] });
  });

  onAdmin('adminTools:setVisible', ({ entity, visible }) => {
    if (!isListedItem(entity)) return "This smart item isn't in the Admin Tools settings.";
    // The SDK gives a player who arrives the visibility that it syncs, and later changes of it.
    if (Sync.getOrNull(entity)?.componentIds.includes(Visibility.componentId)) {
      Visibility.getOrCreateMutable(entity).visible = visible;
    } else {
      visibility.set(entity, visible);
    }
    void room.send('adminTools:visible', { entity, visible });
  });

  onAdmin('adminTools:adminsEdited', () => {
    // A read that is under way may have started before the edit.
    if (!isPreview()) void readAdmins();
  });

  // ── The clock ────────────────────────────────────────────────────────────────

  function tick(dt: number) {
    clock += dt;
    if (!serving && clock > STORAGE_WAIT_SECONDS) serve();
    if (nextStorageRead !== undefined && clock >= nextStorageRead) void restore();
    if (restored && !writing && nextWrite !== undefined && clock >= nextWrite) void store();
    if (reading && clock - reading.since > ADMINS_READ_TIMEOUT_SECONDS) reading = undefined;
    if (started && !isPreview() && !reading && clock >= nextAdminsRead) void readAdmins();
  }
  let started = false;
  void loadRealm().then(() => {
    if (stopped) return;
    started = true;
    void restore();
  });
  engine.addSystem(tick);

  return () => {
    stopped = true;
    engine.removeSystem(tick);
    for (const off of unsubscribe) off();
  };
}
