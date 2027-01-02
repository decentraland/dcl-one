import { NetworkEntity, NetworkParent, SyncComponents, VisibilityComponent } from '@dcl/sdk/ecs';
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
  publishedScreens,
  screenChange,
  soundDisabled,
  stopSyncingPlayers,
  videoPlayers,
  type ScreenChange,
} from './screens';
import { itemActions } from './smartItems';

// The half of the Admin Tools that runs on the scene's multiplayer server. It holds what the
// screens show, the announcement and the hidden smart items. Players ask it for that when they
// arrive. Admins ask it for changes: it checks who sent each one against the scene's admin list,
// which it reads again every few seconds, and tells every player what changed.

/** The admin list is read this often. */
const ADMINS_READ_SECONDS = 5;
/** Reads that admins ask for start this far apart at least. */
const ADMINS_READ_GAP_SECONDS = 1;
/** A call to the gatekeeper, the storage or the runtime with no answer after this long is given up. */
const CALL_TIMEOUT_SECONDS = 20;
/** While the list can't be read, the last one counts for this long. After that nobody is an admin. */
const ADMINS_KEPT_SECONDS = 300;
/** The server answers after this long even if its storage does not. */
const STORAGE_WAIT_SECONDS = 10;
/** The waits before each new read of the storage, after one that failed. The last one repeats. */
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

type Stored = { deployment: string; screens: (ScreenChange & { entity: number })[] };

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

  // The calls under way, and when each one is given up.
  const calls = new Set<{ until: number; giveUp: () => void }>();
  /** The answer of `call`, or an error once it takes too long. A later answer is dropped. */
  function answerOf<T>(call: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry = {
        until: clock + CALL_TIMEOUT_SECONDS,
        giveUp: () => reject(new Error(`no answer after ${CALL_TIMEOUT_SECONDS} seconds`)),
      };
      calls.add(entry);
      call.then(resolve, reject).finally(() => calls.delete(entry));
    });
  }
  function giveUpCalls() {
    for (const entry of calls) {
      if (clock <= entry.until) continue;
      calls.delete(entry);
      entry.giveUp();
    }
  }

  // ── What everybody sees ──────────────────────────────────────────────────────

  // The screens in the settings. Only what admins changed is kept, stored and sent: the rest stays
  // as each player's scene has it, so a video that a visitor started goes on.
  const screens = new Set(publishedScreens(engine).keys());
  const changes = new Map<Entity, ScreenChange>();
  let announcement = { id: '', text: '', author: '' };
  let announcements = 0;
  // The smart items an admin hid or showed, where the SDK does not sync their visibility itself.
  const visibility = new Map<Entity, boolean>();

  // A player's scene must not change a screen past the messages below: nothing that the explorer
  // draws it from, such as its video, material, position and visibility, nor which entity it is on
  // the network. The SDK refuses a component that this scene doesn't have, and runs these checks
  // too before a player's scene can delete the whole entity.
  const network = [NetworkEntity.componentId, NetworkParent.componentId];
  const guarded = [...engine.componentsIter()].filter(
    ({ componentId, componentName }) =>
      componentName.startsWith('core::') || network.includes(componentId),
  ) as unknown as (typeof NetworkEntity)[];
  stopSyncingPlayers(engine, screens);
  for (const entity of screens) {
    for (const component of guarded) component.validateBeforeChange(entity, () => false);
    // The SDK sends a player all that the server's scene has on the entity, synced or not, when the
    // server starts and when the player arrives. That would undo what the screen shows for them.
    VideoPlayer.deleteFrom(entity);
    // Every player's scene also takes the VideoPlayer out of its own list, so an equal list passes.
    Sync.validateBeforeChange(
      entity,
      ({ currentValue, newValue }) =>
        JSON.stringify(currentValue?.componentIds) === JSON.stringify(newValue?.componentIds),
    );
  }

  // The SDK takes any `NetworkEntity` that a player's scene writes on an entity of its own. With a
  // screen's network id there, that entity's components would reach who arrives later as the
  // screen's. A component has one such check for all its entities, so this takes the place of one
  // that the scene's own server code sets on `NetworkEntity`.
  const Network = engine.getComponent(NetworkEntity.componentId) as typeof NetworkEntity;
  Network.validateBeforeChange(({ entity, newValue }) => {
    if (!newValue) return true;
    for (const screen of screens) {
      const id = Network.getOrNull(screen);
      if (id?.networkId === newValue.networkId && id.entityId === newValue.entityId) {
        return entity === screen;
      }
    }
    return true;
  });

  const send = (
    entity: Entity,
    { src, source, playing, volume, loop }: ScreenChange,
    { restart = false, whole = false, to }: { restart?: boolean; whole?: boolean; to?: string[] },
  ) =>
    void room.send(
      'adminTools:screen',
      { entity, src, source, playing, volume, loop, restart, whole },
      to && { to },
    );

  /** Tells `to`, or everybody, all that admins changed on a screen. */
  const sendWhole = (entity: Entity, to?: string[]) =>
    send(entity, changes.get(entity) ?? {}, { whole: true, to });

  // ── Who is an admin ──────────────────────────────────────────────────────────

  let admins: Set<string> | undefined;
  let adminsReadAt = 0;
  let nextAdminsRead = 0;
  let lastAdminsRead = -Infinity;
  let reading = false;

  async function readAdmins() {
    reading = true;
    lastAdminsRead = clock;
    nextAdminsRead = clock + ADMINS_READ_SECONDS;
    const [error, list] = await answerOf(getSceneAdmins()).catch((failure): [string, null] => [
      String(failure),
      null,
    ]);
    if (stopped) return;
    reading = false;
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
      deployment ||= (await answerOf(getSceneInformation({}))).urn;
      const stored = await answerOf(Storage.get<Stored>(SCREENS_RECORD));
      if (stopped) return;
      // An entity's number names another thing in another deployment.
      const list = stored?.deployment === deployment ? stored.screens : [];
      for (const { entity: id, ...fields } of list) {
        const entity = id as Entity;
        if (!screens.has(entity)) continue;
        // What an admin changed since the start is newer than what the storage holds.
        changes.set(entity, { ...screenChange(fields), ...changes.get(entity) });
        if (serving) sendWhole(entity);
      }
      restored = true;
    } catch (error) {
      console.error('[admin-tools] the stored screens could not be read:', error);
      // Nothing is written before a read works: it would replace a record that nobody read.
      const last = STORAGE_READ_RETRY_SECONDS.length - 1;
      nextStorageRead = clock + STORAGE_READ_RETRY_SECONDS[Math.min(reads - 1, last)];
    }
    serve();
  }

  const record = (): Stored => ({
    deployment,
    screens: [...changes].map(([entity, change]) => ({ entity: entity as number, ...change })),
  });

  async function store() {
    nextWrite = undefined;
    writing = true;
    const written = record();
    let stored = false;
    let givenUp = false;
    try {
      const write = Storage.set<Stored>(SCREENS_RECORD, written);
      // A write that was given up can still land, over a newer one. The newest is then written again.
      const landed = () => {
        if (!givenUp || JSON.stringify(written) === JSON.stringify(record())) return;
        nextWrite ??= clock + STORAGE_WRITE_DELAY_SECONDS;
      };
      write.then(landed, () => undefined);
      stored = await answerOf(write);
    } catch (error) {
      givenUp = true;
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
      for (const entity of screens) sendWhole(entity, to);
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

  onAdmin('adminTools:setScreen', ({ entity, restart, ...fields }) => {
    if (!config.videoControl.isEnabled || !screens.has(entity)) {
      return "This screen isn't in the Admin Tools settings.";
    }
    const change = screenChange(fields);
    if (change.src !== undefined && !isAllowedSrc(change.src)) {
      return "This video URL can't be used.";
    }
    if (restart) change.playing = true;
    if (soundDisabled() || !Number.isFinite(change.volume)) delete change.volume;
    else change.volume = Math.min(1, Math.max(0, change.volume!));
    changes.set(entity, { ...changes.get(entity), ...change });
    nextWrite = clock + STORAGE_WRITE_DELAY_SECONDS;
    send(entity, change, { restart });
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
    // A read that is under way may have started before the edit, so another one follows it. It is
    // not replaced: messages that keep coming would then keep every read from ending.
    const soon = Math.max(clock, lastAdminsRead + ADMINS_READ_GAP_SECONDS);
    nextAdminsRead = Math.min(nextAdminsRead, soon);
  });

  // ── The clock ────────────────────────────────────────────────────────────────

  function tick(dt: number) {
    clock += dt;
    giveUpCalls();
    if (!serving && clock > STORAGE_WAIT_SECONDS) serve();
    if (nextStorageRead !== undefined && clock >= nextStorageRead) void restore();
    if (restored && !writing && nextWrite !== undefined && clock >= nextWrite) void store();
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
