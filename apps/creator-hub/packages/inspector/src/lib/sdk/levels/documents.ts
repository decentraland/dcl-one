import type { Entity, IEngine } from '@dcl/ecs';

import type { LocalDataLayer } from '../../data-layer/host';
import type { SdkContextValue } from '../context';
import { t } from '../../i18n';
import { canStage } from '../stage';
import { findCopies, findCopy } from './copies';
import type { Level } from './level';
import type { Place } from './document';
import { getPlace } from './document';
import { createDrafts } from './drafts';
import { createPictures, PICTURE_BACKDROP } from './pictures';
import { getLinks } from './links';
import type { OpenDocument } from './open-document';
import { openDocument } from './open-document';
import type { Override } from './overrides';
import { countCopies, readOverview } from './overview';
import { getNames } from './parts';
import type { LevelSession } from './session';
import { contains } from './sync';

export type Tab = {
  id: string;
  name: string;
  isDirty: boolean;
  /** The tab it was opened from, or null for the scene. */
  from: string | null;
};

export type DocumentsState = {
  /** In the order they were opened. The scene is not among them. */
  tabs: readonly Tab[];
  /** Null while the scene is the one on screen. */
  active: string | null;
  /** Addresses of pictures of the levels that have one. */
  pictures: ReadonlyMap<string, string>;
};

export const NO_DOCUMENTS: DocumentsState = { tabs: [], active: null, pictures: new Map() };

/** What the creator is told. */
export type DocumentEvent =
  /** `updated` is null when the copies would get too many parts at once, and stay as they are. */
  | { kind: 'saved'; name: string; updated: number | null; kept: string[] }
  /** It opened with the edits that were not saved when the editor closed. */
  | { kind: 'restored'; name: string; isOutdated: boolean }
  /** The edits that were not saved when the editor closed can't be read. */
  | { kind: 'unreadable'; name: string }
  /** Its file was changed or deleted by another program, while it has edits of its own. */
  | { kind: 'conflict'; name: string; isGone: boolean };

type Options = {
  scene: SdkContextValue;
  session: LevelSession;
  dataLayer: LocalDataLayer;
  rendererEngine: IEngine;
  onEvent: (event: DocumentEvent) => void;
  /** Called with what the panels edit from now on: a level, or null for the scene. */
  onActivate: (document: OpenDocument | null) => void;
  /** Waits for the edits that are still being made, such as by a tool that writes a file first. */
  settleEdits?: () => Promise<void>;
  /** How it looks when something else comes on screen. Without it, that is from one to the other. */
  motion?: Motion;
};

/** One thing that takes the place of another on screen. Null stands for the scene. */
export type Move = {
  from: string | null;
  to: string | null;
  document: OpenDocument | null;
  /** Into a level, back out of it to where it was opened from, or between any two others. */
  way: 'in' | 'out' | 'across';
  /** The copies that are different since the creator last saw them. */
  changed: Entity[];
};

export type Motion = {
  /** Calls `swap`, which puts it on screen, when the time has come. Rejects when that does. */
  present: (move: Move, swap: () => Promise<void>) => Promise<void>;
  /**
   * A picture of the level alone, as a JPEG file. The creator goes on seeing what was on screen
   * meanwhile. `show` puts it there, and `restore` what was there before.
   */
  takePicture: (
    document: OpenDocument,
    show: () => Promise<void>,
    restore: () => Promise<void>,
  ) => Promise<Uint8Array | null>;
  /** Shows which copies in the scene just changed. */
  showChanged: (copies: readonly Entity[]) => void;
  forget: (id: string) => void;
};

type Entry = {
  document: OpenDocument;
  from: string | null;
  /** What is in its file, as far as is known. */
  onDisk: Level | null;
  selection: Entity[];
};

export type Documents = ReturnType<typeof createDocuments>;

/** The levels that are open next to the scene, one of which can be on screen. */
export function createDocuments(options: Options) {
  const { scene, session, dataLayer, rendererEngine, onEvent, onActivate, motion } = options;
  const settleEdits = options.settleEdits ?? (async () => {});
  const entries = new Map<string, Entry>();
  const drafts = createDrafts(dataLayer.fs);
  const pictures = createPictures(dataLayer.fs);
  const changed = new Map<string | null, Set<Entity>>();
  const listeners = new Set<() => void>();
  let active: string | null = null;
  let sceneSelection: Entity[] = [];
  let state = NO_DOCUMENTS;
  let isDisposed = false;

  const getName = ({ document }: Entry) =>
    getNames(document.sdk.engine).getOrNull(document.top)?.value ?? '';
  const refresh = () => {
    const tabs = [...entries].map(([id, entry]) => ({
      id,
      name: getName(entry),
      isDirty: entry.document.isDirty(),
      from: entry.from,
    }));
    const areSame =
      active === state.active &&
      pictures.getAll() === state.pictures &&
      JSON.stringify(tabs) === JSON.stringify(state.tabs);
    if (areSame) return;
    state = { tabs, active, pictures: pictures.getAll() };
    for (const listener of [...listeners]) listener();
  };

  // Each waits for the one before it, so a double click or a held key can't open a tab twice.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  const getEntry = (id: string) => {
    const entry = entries.get(id);
    if (!entry) throw new Error(t('This level is not open'));
    return entry;
  };
  const getSdk = () => (active === null ? scene : getEntry(active).document.sdk);

  const showStage = async (document: OpenDocument | null, backdrop?: string) => {
    await scene.renderer.showStage?.(
      document && {
        root: document.stageRoot,
        top: document.top,
        sdk: document.sdk,
        ...(backdrop && { backdrop }),
      },
    );
  };

  /** The scene's code would see the parts of a level, and act on them. */
  const stopScene = async () => {
    const { sceneRun } = scene.renderer;
    if (sceneRun?.isRunning()) await sceneRun.reset({ paused: true });
    // One that is to run as soon as it is loaded.
    else sceneRun?.setRunning(false);
  };

  const activate = async (id: string | null) => {
    if (id === active) return;
    if (id !== null) await stopScene();
    const before = getSdk();
    const selection = before.operations.getSelectedEntities();
    if (active === null) sceneSelection = selection;
    else getEntry(active).selection = selection;
    before.operations.updateSelectedEntity(before.engine.RootEntity);
    // Not `dispatch`, which says that the scene is saved, or that it isn't.
    await before.engine.update(1);

    const entry = id === null ? null : getEntry(id);
    const document = entry?.document ?? null;
    const from = active;
    const swap = async () => {
      try {
        const { isDrawn } = await present(id);
        await isDrawn;
      } catch (error) {
        // The panels must not edit a level that isn't in view. From the scene they always can.
        if (id !== null) {
          const { isDrawn } = await present(from);
          isDrawn.catch(reportError);
        }
        throw error;
      }
    };
    if (motion) {
      const way: Move['way'] =
        entry?.from === active
          ? 'in'
          : active !== null && getEntry(active).from === id
            ? 'out'
            : 'across';
      const move = { from: active, to: id, document, way, changed: [...(changed.get(id) ?? [])] };
      await motion.present(move, swap);
    }
    if (active !== id) await swap();
    changed.delete(id);
  };

  /** Gives the panels and the viewport a level, or the scene. */
  const present = async (id: string | null) => {
    const entry = id === null ? null : getEntry(id);
    const document = entry?.document ?? null;
    // Before it is shown, or the panels would first show that nothing is selected.
    const { operations, engine } = document?.sdk ?? scene;
    const Names = getNames(engine);
    const kept = (entry ? entry.selection : sceneSelection).filter(entity => Names.has(entity));
    if (kept.length) operations.updateSelectedEntities(kept, 'replace');
    await engine.update(1);
    active = id;
    const isDrawn = showStage(document);
    onActivate(document);
    refresh();
    return { isDrawn };
  };

  /** Where to open the level: at a copy of it, or in the middle of the scene. */
  const findPlace = (id: string, { engine, operations }: SdkContextValue, top?: Entity): Place => {
    const copies = findCopies(engine).filter(({ link }) => link.level === id);
    const selected = operations
      .getSelectedEntities()
      .map(entity => findCopy(engine, entity)?.top)
      .find(entity => copies.some(copy => copy.top === entity));
    const copy = top ?? selected ?? copies[0]?.top;
    if (copy !== undefined) return getPlace(engine, copy);
    return getFreePlace();
  };
  const getFreePlace = (): Place => [
    { position: getMiddle(scene), rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: ONE },
  ];

  /** `top`: a copy of it in `from`. */
  const openTab = async (id: string, from = getSdk(), top?: Entity) => {
    const level = session.getState().levels.get(id);
    if (!level) throw new Error(t('This level is not in the scene'));
    if (!canStage(scene.engine)) throw new Error(t('The scene is too big to open a level in it'));
    const draft = await drafts.read(level).catch(error => {
      console.error('Failed to read the edits of a level that were not saved:', error);
      onEvent({ kind: 'unreadable', name: level.name });
      return null;
    });
    const document = await openDocument({
      scene,
      rendererEngine,
      dataLayer,
      level,
      draft: draft?.level,
      place: findPlace(id, from, top),
      onChange: () => {
        const entry = entries.get(id);
        if (!entry) return;
        refresh();
        drafts.schedule(id, entry.document);
      },
    });
    entries.set(id, { document, from: active, onDisk: level, selection: [] });
    refresh();
    if (draft) {
      const isOutdated = draft.base !== level.revision;
      onEvent({ kind: 'restored', name: level.name, isOutdated });
    }
  };

  const open = async (id: string, from: SdkContextValue, top?: Entity) => {
    await stopScene();
    if (!entries.has(id)) {
      await openTab(id, from, top);
      // One that came with a project, such as from git, was never pictured here.
      const { document } = getEntry(id);
      if (!pictures.getAll().has(id) && !document.isDirty()) await updatePicture(document);
    }
    await activate(id);
  };

  /**
   * How many edits made here are changing files. Each then brings the tabs along itself: what
   * changes at another time was changed by another program.
   */
  let writing = 0;
  const write = async <T>(task: () => Promise<T>): Promise<T> => {
    writing++;
    try {
      return await task();
    } finally {
      writing--;
    }
  };
  const save = async (id: string) => {
    const entry = getEntry(id);
    const { document } = entry;
    await settleEdits();
    const level = await document.build();
    if (!document.isDirty()) return;
    try {
      await write(() => session.save(level));
    } catch (cause) {
      // What went wrong is a system's message, such as of a disk that is full.
      throw new Error(
        t('{name} was not saved. Your changes are still here.', { name: level.name }),
        { cause },
      );
    }
    entry.onDisk = session.getState().levels.get(id) ?? null;
    document.setSaved(level);
    if (!document.isDirty()) await drafts.remove(id);
    await followFiles({ isOwn: true });
    const { levels, skipped } = session.getState();
    const copies = findCopies(scene.engine).filter(
      ({ link }) => link.level === id || contains(levels, link.level, id),
    );
    const kept = copies
      .filter(({ link }) => link.overrides.length > 0)
      .map(({ top }) => getNames(scene.engine).getOrNull(top)?.value ?? '');
    for (const key of [null, ...entries.keys()]) {
      if (key === active) continue;
      const { engine } = key === null ? scene : getEntry(key).document.sdk;
      const tops = changed.get(key) ?? new Set();
      for (const { top, link } of findCopies(engine)) {
        if (link.level === id || contains(levels, link.level, id)) tops.add(top);
      }
      changed.set(key, tops);
    }
    onEvent({
      kind: 'saved',
      name: level.name,
      updated: skipped.has(id) ? null : countCopies(readOverview(scene.engine), id),
      kept,
    });
    if (active === id) await updatePicture(document);
  };

  const updatePicture = async (document: OpenDocument) => {
    const shown = active === null ? null : getEntry(active).document;
    // A level without a picture is as good as any other.
    try {
      const picture = await motion?.takePicture(
        document,
        () => showStage(document, PICTURE_BACKDROP),
        () => showStage(shown),
      );
      if (picture) await pictures.write(document.id, picture);
    } catch (error) {
      console.error('Failed to take a picture of a level:', error);
    }
    refresh();
  };

  /**
   * Brings the open levels up to date with the files, without losing what isn't saved. `isOwn`:
   * they changed because of an edit made here, or its undo. A tab with edits then gets the same
   * change, or saving it would take that back. `applied`: the one that got a value from a copy.
   */
  const followFiles = async ({
    isOwn = false,
    applied,
  }: { isOwn?: boolean; applied?: string } = {}) => {
    const { levels } = session.getState();
    for (const [id, entry] of entries) {
      const { document } = entry;
      const level = levels.get(id) ?? null;
      const { onDisk } = entry;
      entry.onDisk = level;
      if (level && level.name !== onDisk?.name) await document.followName(level.name);
      const hasChanged = level?.revision !== onDisk?.revision;
      const canReload = level && !document.isDirty();
      if (hasChanged && canReload) await document.reload(level);
      // The copies in it are up to date first: what they get from their own file is no edit.
      await document.session.load();
      if (!hasChanged || canReload) continue;
      if (isOwn && level && onDisk) {
        await document.merge(onDisk, level, { isForced: id === applied });
      } else {
        document.setSaved(level);
        if (!isOwn) onEvent({ kind: 'conflict', name: getName(entry), isGone: !level });
      }
    }
    refresh();
  };

  /** Brings the scene and every open level up to date after one of them wrote files. */
  const followAll = async () => {
    await session.load();
    await followFiles();
  };
  /** What an edit from the panels goes through: undo takes it back where it was made. */
  const getSession = () => (active === null ? session : getEntry(active).document.session);

  /** Makes the own values of a copy the level's, for one override or for all. */
  const applyToLevel = async (from: string | null, top: Entity, override?: Override) => {
    const { sdk, session: own } = from === null ? { sdk: scene, session } : getEntry(from).document;
    const applied = getLinks(sdk.engine).getOrNull(top)?.level;
    await write(async () => {
      await own.applyToLevel(top, override);
      if (own !== session) await session.load();
    });
    await followFiles({ isOwn: true, applied });
  };

  /** Follows an undo or a redo of what is on screen, which can have changed files too. */
  const loadAfterHistory = async () => {
    const own = getSession();
    await write(async () => {
      await own.loadAfterHistory();
      if (own !== session) await session.load();
    });
    await enqueue(() => followFiles({ isOwn: true }));
  };

  /** The name of a level that has a copy of this one inside, saved or not. */
  const findUser = (id: string): string | null => {
    for (const { uses, name } of session.getState().levels.values()) {
      if (uses.has(id)) return name;
    }
    const user = [...entries.values()].find(({ document }) =>
      findCopies(document.sdk.engine).some(({ link }) => link.level === id),
    );
    return user ? getName(user) : null;
  };

  /** The levels that an open one has copies of, saved or not. */
  const findUses = (id: string): ReadonlySet<string> => {
    const document = entries.get(id)?.document;
    return new Set(document && findCopies(document.sdk.engine).map(({ link }) => link.level));
  };

  const rename = async (id: string, name: string) => {
    const document = active === id ? getEntry(id).document : null;
    if (session.getState().levels.get(id)?.name === name) return;
    await getSession().rename(
      id,
      name,
      document
        ? () => getNames(document.sdk.engine).createOrReplace(document.top, { value: name })
        : undefined,
    );
    await followAll();
  };

  const duplicate = async (id: string) => {
    const copy = await getSession().duplicate(id);
    await followAll();
    await pictures.copy(id, copy);
    refresh();
    return copy;
  };

  const remove = async (id: string) => {
    const user = findUser(id);
    const { name } = session.getState().levels.get(id) ?? { name: '' };
    if (user !== null)
      throw new Error(
        t('{name} is used inside {user}. Take it out of there first', { name, user }),
      );
    // Its copies are there, so that is where undo brings all of it back.
    await activate(null);
    const copies = await session.remove(id);
    // Only now: its edits that are not saved are needed while the file can still turn out to stay.
    if (entries.has(id)) await close(id);
    await followAll();
    return copies;
  };

  const discard = async (id: string) => {
    const { document } = getEntry(id);
    const level = session.getState().levels.get(id);
    if (!level) throw new Error(t('The file of this level is gone. Save it to get it back'));
    await document.discard(level);
    await drafts.remove(id);
    refresh();
  };

  /** Gives levels of the scene the version from outside, also the ones that are open. */
  const replace = async (prepare: Parameters<LevelSession['replace']>[0]) => {
    await settleEdits();
    // Undo takes it back there, for all of them.
    await activate(null);
    await write(() => session.replace(prepare));
    await followFiles({ isOwn: true });
  };

  /** Shows a level alone for as long as it takes to get a picture. Null while the scene runs. */
  const takePicture = async (level: Level) => {
    const isPlaying = scene.renderer.sceneRun?.isRunning();
    if (!motion || isPlaying || !canStage(scene.engine)) return null;
    const document = await openDocument({
      scene,
      rendererEngine,
      dataLayer,
      level,
      place: getFreePlace(),
      onChange: () => {},
    });
    const shown = active === null ? null : getEntry(active).document;
    try {
      return await motion.takePicture(
        document,
        () => showStage(document, PICTURE_BACKDROP),
        () => showStage(shown),
      );
    } finally {
      await document.close();
    }
  };

  const close = async (id: string) => {
    const { document, from } = getEntry(id);
    const next = from !== null && entries.has(from) ? from : null;
    if (active === id) await activate(next);
    await settleEdits();
    entries.delete(id);
    // What was opened from it goes back to where it would have.
    for (const entry of entries.values()) if (entry.from === id) entry.from = next;
    refresh();
    changed.delete(id);
    motion?.forget(id);
    await drafts.remove(id);
    await document.close();
  };

  let levels = session.getState().levels;
  const stop = session.subscribe(() => {
    const next = session.getState().levels;
    if (next === levels) return;
    levels = next;
    if (!writing && entries.size) void enqueue(() => followFiles()).catch(reportError);
  });

  return {
    getState: () => state,
    getActive: (): OpenDocument | null => (active === null ? null : getEntry(active).document),
    /** Every open one, in the order of the tabs. */
    getAll: (): OpenDocument[] => [...entries.values()].map(({ document }) => document),
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Opens the level in a tab, where its copy `top` is, or goes to the tab it is open in. */
    open(id: string, top?: Entity) {
      // What is on screen can be something else once its turn comes, with other entities.
      const from = getSdk();
      return enqueue(() => open(id, from, top));
    },
    /** Opens tabs for the edits that were not saved when the editor closed, behind the scene. */
    async restore() {
      await enqueue(async () => {
        await pictures.load(session.getState().levels.values());
        refresh();
        if (isDisposed) return;
        for (const id of await drafts.list(session.getState().levels.values())) {
          if (!entries.has(id)) await openTab(id);
        }
      });
    },
    activate: (id: string | null) => enqueue(() => activate(id)),
    save: (id: string) => enqueue(() => save(id)),
    /** Whether it has edits that are not saved, also one that was made a moment ago. */
    isDirty(id: string) {
      return enqueue(async () => {
        const document = entries.get(id)?.document;
        await settleEdits();
        await document?.flush();
        return !!document?.isDirty();
      });
    },
    /** Closes the tab with what isn't saved in it, and goes back to where it was opened from. */
    close: (id: string) => enqueue(() => close(id)),
    /** Goes back to the version in the file, as one undo step. */
    discard: (id: string) => enqueue(() => discard(id)),
    /** The copy is one of what is on screen now. */
    applyToLevel(top: Entity, override?: Override) {
      const from = active;
      return enqueue(() => applyToLevel(from, top, override));
    },
    loadAfterHistory,
    rename: (id: string, name: string) => enqueue(() => rename(id, name)),
    /** Returns the id of the new one. */
    duplicate: (id: string) => enqueue(() => duplicate(id)),
    findUser,
    findUses,
    /** Closes its tab and deletes it. Returns its copies, which are ordinary entities now. */
    remove: (id: string) => enqueue(() => remove(id)),
    replace: (prepare: Parameters<LevelSession['replace']>[0]) => enqueue(() => replace(prepare)),
    /** Null where that can't be. */
    takePicture: (level: Level) => enqueue(() => takePicture(level)),
    async setPicture(id: string, picture: Uint8Array) {
      await pictures.write(id, picture);
      refresh();
    },
    /** Shows which copies just changed, while the scene is on screen. */
    showChanged(copies: readonly Entity[]) {
      if (active === null) motion?.showChanged(copies);
    },
    settle: () => enqueue(async () => {}),
    async dispose() {
      isDisposed = true;
      stop();
      await enqueue(async () => {
        // The viewport can be gone already, and what is open has to be closed all the same.
        await activate(null).catch(reportError);
        // The drafts stay: this is not the creator closing them.
        for (const { document } of entries.values()) await document.close();
        entries.clear();
        pictures.dispose();
        refresh();
      });
    },
  };
}

const reportError = (error: unknown) =>
  console.error('Failed to bring an open level up to date:', error);

const ONE = { x: 1, y: 1, z: 1 };
const PARCEL = 16;

function getMiddle({ engine, components }: SdkContextValue) {
  const layout = components.Scene.getOrNull(engine.RootEntity)?.layout;
  if (!layout?.parcels.length) return { x: PARCEL / 2, y: 0, z: PARCEL / 2 };
  const middleOf = (values: number[], base: number) =>
    ((Math.min(...values) + Math.max(...values) + 1) / 2 - base) * PARCEL;
  return {
    x: middleOf(
      layout.parcels.map(({ x }) => x),
      layout.base.x,
    ),
    y: 0,
    z: middleOf(
      layout.parcels.map(({ y }) => y),
      layout.base.y,
    ),
  };
}
