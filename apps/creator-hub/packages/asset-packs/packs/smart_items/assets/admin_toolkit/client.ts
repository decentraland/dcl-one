import { RealmInfo, SyncComponents, VisibilityComponent } from '@dcl/sdk/ecs';
import type { Entity, IEngine } from '@dcl/sdk/ecs';
import { getSceneInformation } from '~system/Runtime';
import { room, type MessageName, type MessageOf } from './messages';
import {
  CAST_SRC_PREFIX,
  LIVEKIT_STREAM_SRC,
  publishedScreens,
  screenChange,
  soundDisabled,
  stopSyncingPlayers,
  videoPlayers,
  type RoomSource,
  type Screen,
  type ScreenChange,
} from './screens';
import { runAction } from './smartItems';

// Every player's half of the exchange with the scene's multiplayer server. It asks the server what
// the screens show when the player arrives, and applies what the server says from then on. The panel
// asks for changes here. Only a press of an admin sends one: nothing that the scene sets as it loads
// does. A change is applied when the server announces it, on the admin's own scene too.

/** A hello with no answer is sent again after this long. */
const HELLO_RETRY_SECONDS = 2;
/**
 * The server of an empty scene starts when the first player arrives, and can take a couple of
 * minutes. After this long the panel says that it isn't answering. The hellos never stop.
 */
const NO_SERVER_SECONDS = 180;
/** The explorer needs a moment to join the scene's room. After this long it is a problem. */
const NO_ROOM_SECONDS = 15;
/** A server that is back at once isn't worth a word. */
const RECONNECT_QUIET_SECONDS = 1;
/** A request with no answer after this long means that the server stopped. */
const ANSWER_SECONDS = 5;
const NOTICE_SECONDS = 6;
const RESTART_PAUSE_SECONDS = 0.2;

export type VideoSource = 'video-url' | RoomSource;
export type ServerStatus = {
  tone: 'pending' | 'error' | 'success';
  text: string;
  /** A second line. */
  detail?: string;
};
export type Announcement = { id: string; text: string; author: string };

let screens = new Map<Entity, Screen>();
let announcement: Announcement | undefined;
let running = false;
let connected = false;
/** The server answered before, in this visit. */
let known = false;
/** The scene does not ask for a multiplayer server, so none will come. */
let noServer = false;
/** Seconds since the server was last known to be there. */
let alone = 0;
/** Seconds since the explorer was last in the scene's room, where the server is too. */
let outOfRoom = 0;
let nextHello = 0;
/** Seconds since the oldest request with no answer. */
let unanswered: number | undefined;
/** What the panel says for a few seconds, about something that just happened. */
let passing: { status: ServerStatus; left: number } | undefined;

// ── What the panel and the announcement card read ──────────────────────────────

/**
 * What a screen shows, as the server says. Not from its `VideoPlayer`, which a visitor can write.
 * `undefined`: the screen isn't in the item's settings.
 */
export const screenSrc = (entity: Entity) => screens.get(entity)?.src;

/** What kind of source a screen shows: the same on every admin's panel. */
export function screenSource(entity: Entity): VideoSource | undefined {
  const { src, source } = screens.get(entity) ?? {};
  if (!src) return undefined;
  if (!src.startsWith(CAST_SRC_PREFIX)) return 'video-url';
  return source ?? (src === LIVEKIT_STREAM_SRC ? 'live' : 'dcl-cast');
}

export const currentAnnouncement = () => announcement;

const say = (status: ServerStatus) => {
  passing = { status, left: NOTICE_SECONDS };
};

const minutes = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/**
 * What the panel tells the admin about the server; nothing while all is well. Each line fits in the
 * panel's width: in some explorers a label that wraps covers what is below it.
 */
export function serverStatus(): ServerStatus | undefined {
  if (passing) return passing.status;
  if (connected) return undefined;
  if (noServer) {
    return {
      tone: 'error',
      text: 'Multiplayer server is off in this scene',
      detail: 'Set "authoritativeMultiplayer": true in scene.json.',
    };
  }
  if (outOfRoom >= NO_ROOM_SECONDS) {
    return {
      tone: 'error',
      text: `Can't connect to this scene's room (${minutes(outOfRoom)})`,
      detail: 'Still trying. Check your internet connection.',
    };
  }
  if (alone >= NO_SERVER_SECONDS) {
    return {
      tone: 'error',
      text: `The scene's server isn't answering (${minutes(alone)})`,
      detail: 'Still trying. No need to reload.',
    };
  }
  if (known) {
    if (alone < RECONNECT_QUIET_SECONDS) return undefined;
    return {
      tone: 'pending',
      text: `Reconnecting to the scene's server (${minutes(alone)})`,
      detail: "Changes can't be made until it's back. No need to reload.",
    };
  }
  return {
    tone: 'pending',
    text: `Waiting for the scene's server to start (${minutes(alone)})`,
    detail: 'This can take a couple of minutes. No need to reload.',
  };
}

// ── What an admin asks for ─────────────────────────────────────────────────────

// Each returns whether it was sent. While the server isn't there a request is dropped, and the panel
// says so: sent later, it would be a surprise.
function request<K extends MessageName>(type: K, data: MessageOf<K>): boolean {
  if (!connected) {
    if (!noServer) {
      say({
        tone: 'error',
        text: "Not done: the scene's server isn't connected yet",
        detail: 'Try again when it is.',
      });
    }
    return false;
  }
  unanswered ??= 0;
  passing = undefined;
  void room.send(type, data as never);
  return true;
}

type ScreenRequest = Omit<MessageOf<'adminTools:setScreen'>, 'entity' | 'source'> & {
  source?: RoomSource;
};

const NO_CHANGE = {
  src: undefined,
  source: undefined,
  playing: undefined,
  volume: undefined,
  loop: undefined,
  restart: undefined,
};

export const setScreen = (entity: Entity, change: Partial<ScreenRequest>) =>
  request('adminTools:setScreen', { ...NO_CHANGE, ...change, entity });

export const announce = (text: string, author: string) =>
  request('adminTools:announce', { text, author });

export const clearAnnouncement = () => announce('', '');

export const playAction = (entity: Entity, action: string) =>
  request('adminTools:playAction', { entity, action });

export const setVisible = (entity: Entity, visible: boolean) =>
  request('adminTools:setVisible', { entity, visible });

/** Tells the server to read the admin list now, and it tells the other admins. */
export function reportAdminsEdited() {
  // Not a `request`: the server answers only when the list changed.
  if (connected) void room.send('adminTools:adminsEdited', {});
}

// ── Following the server ───────────────────────────────────────────────────────

/** Whether the scene's `scene.json` turns the multiplayer server off, or says nothing about it. */
async function readNoServer(): Promise<boolean> {
  try {
    const { metadataJson } = await getSceneInformation({});
    return JSON.parse(metadataJson).authoritativeMultiplayer !== true;
  } catch (error) {
    console.error('[admin-tools] the scene settings could not be read:', error);
    return false;
  }
}

/**
 * Starts this player's half. Returns what stops it. `readAdmins` runs when the admin list may have
 * changed: when the server says so, and each time it answers, as nobody told this player before.
 */
export function startClient(engine: IEngine, readAdmins: () => void): () => void {
  if (running) throw new Error('[admin-tools] a scene has one Admin Tools item');
  running = true;
  connected = false;
  known = false;
  noServer = false;
  alone = 0;
  outOfRoom = 0;
  nextHello = 0;
  unanswered = undefined;
  passing = undefined;
  announcement = undefined;

  let stopped = false;
  const VideoPlayer = videoPlayers(engine);
  const Visibility = engine.getComponent(
    VisibilityComponent.componentId,
  ) as typeof VisibilityComponent;
  const Sync = engine.getComponent(SyncComponents.componentId) as typeof SyncComponents;
  const Realm = engine.getComponent(RealmInfo.componentId) as typeof RealmInfo;

  // Until the server answers, a screen shows what the scene was published with.
  const published = publishedScreens(engine);
  screens = new Map(published);
  // What admins changed on each screen, as the server said.
  const changes = new Map<Entity, ScreenChange>();
  stopSyncingPlayers(engine, screens.keys());

  // A Restart is two writes with a pause between them: the explorer seeks only when the player's
  // state changes. The position each write left is cleared by the next change that isn't a Restart.
  const restarts = new Map<Entity, { waited: number; skipTick: boolean }>();
  const restartPositions = new Map<Entity, { src: string; position: number }>();

  function applyScreen(message: MessageOf<'adminTools:screen'>) {
    const { entity, restart, whole } = message;
    const before = screens.get(entity);
    if (!before) return;
    const change = screenChange(message);
    const earlier = changes.get(entity);
    changes.set(entity, whole ? change : { ...earlier, ...change });
    const now: Screen = { ...published.get(entity)!, ...changes.get(entity) };
    screens.set(entity, now);
    const video = VideoPlayer.getMutableOrNull(entity);
    if (!video) return;

    // Only what an admin changed is written, and what a new server no longer knows goes back.
    const written = whole ? { ...earlier, ...change } : change;
    if (!Object.keys(written).length) return;
    // A change of the volume or the loop leaves a Restart under way.
    if (now.src !== before.src || now.playing !== before.playing) restarts.delete(entity);
    const seek = restartPositions.get(entity);
    const ownSeek = seek?.src === video.src && seek?.position === video.position;
    if ('src' in written) video.src = now.src;
    if ('volume' in written) video.volume = now.volume;
    if ('loop' in written) video.loop = now.loop;
    if (restart) {
      video.playing = false;
      video.position = -1;
      restartPositions.set(entity, { src: video.src, position: -1 });
      restarts.set(entity, { waited: 0, skipTick: true });
    } else if (!restarts.has(entity)) {
      if ('src' in written || 'playing' in written) video.playing = now.playing;
      if (ownSeek) video.position = undefined;
      restartPositions.delete(entity);
    }
  }

  function finishRestarts(dt: number) {
    for (const [entity, restart] of restarts) {
      // Even a long first tick must leave the pause in one complete update.
      if (restart.skipTick) {
        restart.skipTick = false;
        continue;
      }
      restart.waited += dt;
      if (restart.waited < RESTART_PAUSE_SECONDS) continue;
      restarts.delete(entity);
      const video = VideoPlayer.getMutableOrNull(entity);
      if (!video) continue;
      video.playing = true;
      video.position = 0;
      restartPositions.set(entity, { src: video.src, position: 0 });
    }
  }

  // Whatever else writes a screen's source, it goes back to what the server says. With the sound off
  // in the settings, so does its volume.
  function keepScreens() {
    const muted = soundDisabled();
    for (const [entity, { src, playing }] of screens) {
      const video = VideoPlayer.getOrNull(entity);
      if (!video) continue;
      if (muted && video.volume !== 0) VideoPlayer.getMutable(entity).volume = 0;
      if (video.src === src) continue;
      const mutable = VideoPlayer.getMutable(entity);
      mutable.src = src;
      mutable.playing = playing;
    }
  }

  // The wait is counted from when the server was lost, so a second sign of it doesn't start it again.
  function disconnect() {
    if (connected) alone = 0;
    connected = false;
    nextHello = 0;
    unanswered = undefined;
  }

  // The smart items an admin hid or showed, and how each was before. A server that starts again
  // forgets them. The ones whose visibility the SDK syncs are not here: the SDK keeps those.
  const visibleBefore = new Map<Entity, boolean>();
  // The ones the server named since the last hello.
  const named = new Set<Entity>();
  const isVisible = (entity: Entity) => Visibility.getOrNull(entity)?.visible ?? true;

  function show(entity: Entity, visible: boolean) {
    if (isVisible(entity) !== visible) Visibility.getOrCreateMutable(entity).visible = visible;
  }

  function forgetVisibility() {
    for (const [entity, visible] of visibleBefore) {
      if (named.has(entity)) continue;
      show(entity, visible);
      visibleBefore.delete(entity);
    }
  }

  const unsubscribe: (() => void)[] = [];
  const on = <K extends MessageName>(type: K, apply: (data: MessageOf<K>) => void) =>
    unsubscribe.push(
      room.onMessage(type, data => {
        unanswered = undefined;
        apply(data as MessageOf<K>);
      }),
    );

  on('adminTools:started', disconnect);
  on('adminTools:welcome', () => {
    if (!connected && alone >= HELLO_RETRY_SECONDS) {
      say({ tone: 'success', text: "Connected to the scene's server" });
    }
    connected = true;
    known = true;
    forgetVisibility();
    readAdmins();
  });
  on('adminTools:screen', applyScreen);
  on('adminTools:announcement', ({ id, text, author }) => {
    announcement = text ? { id, text, author } : undefined;
  });
  on('adminTools:visible', ({ entity, visible }) => {
    if (!Sync.getOrNull(entity)?.componentIds.includes(Visibility.componentId)) {
      if (!visibleBefore.has(entity)) visibleBefore.set(entity, isVisible(entity));
      named.add(entity);
    }
    show(entity, visible);
  });
  on('adminTools:runAction', ({ entity, action }) => runAction(engine, entity, action));
  on('adminTools:adminsChanged', readAdmins);
  on('adminTools:refused', ({ reason }) => {
    say({ tone: 'error', text: reason });
  });
  unsubscribe.push(
    room.onReady(ready => {
      if (!ready) disconnect();
    }),
  );

  function tick(dt: number) {
    finishRestarts(dt);
    keepScreens();
    if (passing && (passing.left -= dt) <= 0) passing = undefined;
    outOfRoom = Realm.getOrNull(engine.RootEntity)?.isConnectedSceneRoom ? 0 : outOfRoom + dt;
    if (unanswered !== undefined && (unanswered += dt) > ANSWER_SECONDS) disconnect();
    if (connected) return;
    alone += dt;
    nextHello -= dt;
    // Sent before the room is ready it would wait in a queue, with the retries behind it.
    if (nextHello > 0 || !room.isReady()) return;
    nextHello = HELLO_RETRY_SECONDS;
    named.clear();
    void room.send('adminTools:hello', {});
  }
  engine.addSystem(tick);
  void readNoServer().then(off => {
    if (!stopped) noServer = off;
  });

  return () => {
    stopped = true;
    engine.removeSystem(tick);
    for (const off of unsubscribe) off();
    running = false;
    connected = false;
    announcement = undefined;
    screens = new Map();
  };
}
