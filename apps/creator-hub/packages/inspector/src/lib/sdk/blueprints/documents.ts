import type { Entity, IEngine } from '@dcl/ecs';

import type { LocalDataLayer } from '../../data-layer/host';
import { onHistoryApplied } from '../../tools/history';
import type { SdkContextValue } from '../context';
import { canStage } from '../stage';
import { findCopies, findCopy } from './copies';
import type { Blueprint } from './blueprint';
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
import type { BlueprintSession } from './session';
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
  /** Addresses of pictures of the blueprints that have one. */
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
  session: BlueprintSession;
  dataLayer: LocalDataLayer;
  rendererEngine: IEngine;
  onEvent: (event: DocumentEvent) => void;
  /** Called with what the panels edit from now on: a blueprint, or null for the scene. */
  onActivate: (document: OpenDocument | null) => void;
  /** How it looks when something else comes on screen. Without it, that is from one to the other. */
  motion?: Motion;
};

/** One thing that takes the place of another on screen. Null stands for the scene. */
export type Move = {
  from: string | null;
  to: string | null;
  document: OpenDocument | null;
  /** Into a blueprint, back out of it to where it was opened from, or between any two others. */
  way: 'in' | 'out' | 'across';
  /** The copies that are different since the creator last saw them. */
  changed: Entity[];
};

export type Motion = {
  /** Calls `swap`, which puts it on screen, when the time has come. */
  present: (move: Move, swap: () => Promise<void>) => Promise<void>;
  /**
   * A picture of the blueprint alone, as a JPEG file. The creator goes on seeing what was on screen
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

type OnDisk = Pick<Blueprint, 'revision' | 'name'> | null;

type Entry = {
  document: OpenDocument;
  from: string | null;
  /** What is in its file, as far as is known. */
  onDisk: OnDisk;
  selection: Entity[];
};

export type Documents = ReturnType<typeof createDocuments>;

/** The blueprints that are open next to the scene, one of which can be on screen. */
export function createDocuments(options: Options) {
  const { scene, session, dataLayer, rendererEngine, onEvent, onActivate, motion } = options;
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
    if (!entry) throw new Error('This blueprint is not open');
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

  const activate = async (id: string | null) => {
    if (id === active) return;
    const before = getSdk();
    const selection = before.operations.getSelectedEntities();
    if (active === null) sceneSelection = selection;
    else getEntry(active).selection = selection;
    before.operations.updateSelectedEntity(before.engine.RootEntity);
    // Not `dispatch`, which says that the scene is saved, or that it isn't.
    await before.engine.update(1);

    const entry = id === null ? null : getEntry(id);
    const document = entry?.document ?? null;
    const swap = async () => {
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
      await isDrawn;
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

  /** Where to open the blueprint: at a copy of it, or in the middle of the scene. */
  const findPlace = (id: string, top?: Entity): Place => {
    const { engine, operations } = getSdk();
    const copies = findCopies(engine).filter(({ link }) => link.blueprint === id);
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

  /**
   * Whether the engine can show a blueprint alone. It answers once it has the scene, so a tab
   * doesn't wait for that longer than the creator would.
   */
  const canShow = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isLate = new Promise<never>((_, reject) => {
      const error = new Error('The scene is still loading. Try again once it is on screen');
      timer = setTimeout(reject, SHOW_LIMIT_MS, error);
    });
    try {
      return await Promise.race([scene.renderer.canShowStage?.() ?? true, isLate]);
    } finally {
      clearTimeout(timer);
    }
  };

  const openTab = async (id: string, top?: Entity) => {
    const blueprint = session.getState().blueprints.get(id);
    if (!blueprint) throw new Error('This blueprint is not in the scene');
    if (!canStage(scene.engine)) throw new Error('The scene is too big to open a blueprint in it');
    if (!(await canShow())) {
      throw new Error(
        'This 3D engine cannot open a blueprint. Its copies still work. Update Creator Hub to open it.',
      );
    }
    const draft = await drafts.read(blueprint).catch(error => {
      console.error('Failed to read the edits of a blueprint that were not saved:', error);
      onEvent({ kind: 'unreadable', name: blueprint.name });
      return null;
    });
    const document = await openDocument({
      scene,
      rendererEngine,
      dataLayer,
      blueprint,
      draft: draft?.blueprint,
      place: findPlace(id, top),
      onChange: () => {
        const entry = entries.get(id);
        if (!entry) return;
        refresh();
        drafts.schedule(id, entry.document);
      },
    });
    entries.set(id, { document, from: active, onDisk: blueprint, selection: [] });
    refresh();
    if (draft) {
      const isOutdated = draft.base !== blueprint.revision;
      onEvent({ kind: 'restored', name: blueprint.name, isOutdated });
    }
  };

  const open = async (id: string, top?: Entity) => {
    const { sceneRun } = scene.renderer;
    if (sceneRun?.isRunning()) await sceneRun.reset({ paused: true });
    if (!entries.has(id)) {
      await openTab(id, top);
      // One that came with a project, such as from git, was never pictured here.
      const { document } = getEntry(id);
      if (!pictures.getAll().has(id) && !document.isDirty()) await updatePicture(document);
    }
    await activate(id);
  };

  /** Whether the files are changing because of an edit made here, which brings the tabs along. */
  let isWriting = false;
  const save = async (id: string) => {
    const entry = getEntry(id);
    const { document } = entry;
    const blueprint = await document.build();
    if (!document.isDirty()) return;
    isWriting = true;
    try {
      await session.save(blueprint);
    } catch (cause) {
      // What went wrong is a system's message, such as of a disk that is full.
      throw new Error(`${blueprint.name} was not saved. Your changes are still here.`, { cause });
    } finally {
      isWriting = false;
    }
    entry.onDisk = session.getState().blueprints.get(id) ?? null;
    document.setSaved(blueprint);
    if (!document.isDirty()) await drafts.remove(id);
    await followFiles({ isOwn: true });
    const { blueprints, skipped } = session.getState();
    const copies = findCopies(scene.engine).filter(
      ({ link }) => link.blueprint === id || contains(blueprints, link.blueprint, id),
    );
    const kept = copies
      .filter(({ link }) => link.overrides.length > 0)
      .map(({ top }) => getNames(scene.engine).getOrNull(top)?.value ?? '');
    for (const key of [null, ...entries.keys()]) {
      if (key === active) continue;
      const { engine } = key === null ? scene : getEntry(key).document.sdk;
      const tops = changed.get(key) ?? new Set();
      for (const { top, link } of findCopies(engine)) {
        if (link.blueprint === id || contains(blueprints, link.blueprint, id)) tops.add(top);
      }
      changed.set(key, tops);
    }
    onEvent({
      kind: 'saved',
      name: blueprint.name,
      updated: skipped.has(id) ? null : countCopies(readOverview(scene.engine), id),
      kept,
    });
    if (active === id) await updatePicture(document);
  };

  const updatePicture = async (document: OpenDocument) => {
    const shown = active === null ? null : getEntry(active).document;
    // A blueprint without a picture is as good as any other.
    try {
      const picture = await motion?.takePicture(
        document,
        () => showStage(document, PICTURE_BACKDROP),
        () => showStage(shown),
      );
      if (picture) await pictures.write(document.id, picture);
    } catch (error) {
      console.error('Failed to take a picture of a blueprint:', error);
    }
    refresh();
  };

  /**
   * Brings the open blueprints up to date with the files, without losing what isn't saved. `isOwn`:
   * they changed because of an edit made here. A tab with edits then only gets new copies inside,
   * as its file did, and saving it loses nothing.
   */
  const followFiles = async ({ isOwn = false } = {}) => {
    const { blueprints } = session.getState();
    for (const [id, entry] of entries) {
      const { document } = entry;
      const blueprint = blueprints.get(id) ?? null;
      const { onDisk } = entry;
      entry.onDisk = blueprint;
      if (blueprint && blueprint.name !== onDisk?.name) await document.followName(blueprint.name);
      if (blueprint?.revision !== onDisk?.revision) {
        if (blueprint && !document.isDirty()) await document.reload(blueprint);
        else {
          document.setSaved(blueprint);
          if (!isOwn) onEvent({ kind: 'conflict', name: getName(entry), isGone: !blueprint });
        }
      }
      await document.session.load();
    }
    refresh();
  };

  /** Brings the scene and every open blueprint up to date after one of them wrote files. */
  const followAll = async () => {
    await session.load();
    await followFiles();
  };
  /** What an edit from the panels goes through: undo takes it back where it was made. */
  const getSession = () => (active === null ? session : getEntry(active).document.session);

  /** Makes the own values of a copy on screen the blueprint's, for one override or for all. */
  const applyToBlueprint = async (top: Entity, override?: Override) => {
    const id = getLinks(getSdk().engine).getOrNull(top)?.blueprint;
    const entry = id === undefined ? undefined : entries.get(id);
    if (entry?.document.isDirty()) {
      // Saving that tab later would take the value away again, from this copy too.
      throw new Error(
        `${getName(entry)} is open with changes that are not saved. Save or discard them first`,
      );
    }
    isWriting = true;
    try {
      await getSession().applyToBlueprint(top, override);
      if (active !== null) await session.load();
    } finally {
      isWriting = false;
    }
    await followFiles({ isOwn: true });
  };

  /** The name of a blueprint that has a copy of this one inside, saved or not. */
  const findUser = (id: string): string | null => {
    for (const { uses, name } of session.getState().blueprints.values()) {
      if (uses.has(id)) return name;
    }
    const user = [...entries.values()].find(({ document }) =>
      findCopies(document.sdk.engine).some(({ link }) => link.blueprint === id),
    );
    return user ? getName(user) : null;
  };

  const rename = async (id: string, name: string) => {
    const document = active === id ? getEntry(id).document : null;
    if (session.getState().blueprints.get(id)?.name === name) return;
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
    const { name } = session.getState().blueprints.get(id) ?? { name: '' };
    if (user !== null)
      throw new Error(`${name} is used inside ${user}. Take it out of there first`);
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
    const blueprint = session.getState().blueprints.get(id);
    if (!blueprint) throw new Error('The file of this blueprint is gone. Save it to get it back');
    await document.discard(blueprint);
    await drafts.remove(id);
    refresh();
  };

  /** Shows a blueprint alone for as long as it takes to get a picture of it. */
  const takePicture = async (blueprint: Blueprint) => {
    if (!motion || !canStage(scene.engine)) return null;
    // A blueprint without a picture is as good as any other.
    if (!(await canShow().catch(() => false))) return null;
    const document = await openDocument({
      scene,
      rendererEngine,
      dataLayer,
      blueprint,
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
    entries.delete(id);
    // What was opened from it goes back to where it would have.
    for (const entry of entries.values()) if (entry.from === id) entry.from = next;
    refresh();
    changed.delete(id);
    motion?.forget(id);
    await drafts.remove(id);
    await document.close();
  };

  let blueprints = session.getState().blueprints;
  const stops = [
    session.subscribe(() => {
      const next = session.getState().blueprints;
      if (next === blueprints) return;
      blueprints = next;
      if (!isWriting && entries.size) void enqueue(() => followFiles()).catch(reportError);
    }),
    onHistoryApplied(() => {
      const document = active === null ? null : getEntry(active).document;
      if (!document) return;
      void enqueue(async () => {
        await document.session.loadAfterHistory();
        await session.load();
      }).catch(reportError);
    }),
  ];

  return {
    getState: () => state,
    getActive: (): OpenDocument | null => (active === null ? null : getEntry(active).document),
    /** Every open one, in the order of the tabs. */
    getAll: (): OpenDocument[] => [...entries.values()].map(({ document }) => document),
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Opens the blueprint in a tab, where its copy `top` is, or goes to the tab it is open in. */
    open: (id: string, top?: Entity) => enqueue(() => open(id, top)),
    /** Opens tabs for the edits that were not saved when the editor closed, behind the scene. */
    async restore() {
      await enqueue(async () => {
        await pictures.load(session.getState().blueprints.values());
        refresh();
      });
      // The scene can take a while, and what the creator does meanwhile doesn't wait for this.
      await scene.renderer.canShowStage?.();
      await enqueue(async () => {
        if (isDisposed) return;
        for (const id of await drafts.list(session.getState().blueprints.values())) {
          if (!entries.has(id)) await openTab(id);
        }
      });
    },
    activate: (id: string | null) => enqueue(() => activate(id)),
    save: (id: string) => enqueue(() => save(id)),
    /** Closes the tab with what isn't saved in it, and goes back to where it was opened from. */
    close: (id: string) => enqueue(() => close(id)),
    /** Goes back to the version in the file, as one undo step. */
    discard: (id: string) => enqueue(() => discard(id)),
    applyToBlueprint: (top: Entity, override?: Override) =>
      enqueue(() => applyToBlueprint(top, override)),
    rename: (id: string, name: string) => enqueue(() => rename(id, name)),
    /** Returns the id of the new one. */
    duplicate: (id: string) => enqueue(() => duplicate(id)),
    findUser,
    /** Closes its tab and deletes it. Returns its copies, which are ordinary entities now. */
    remove: (id: string) => enqueue(() => remove(id)),
    /** Null where that can't be. */
    takePicture: (blueprint: Blueprint) => enqueue(() => takePicture(blueprint)),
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
      for (const stop of stops) stop();
      await enqueue(async () => {
        await activate(null);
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
  console.error('Failed to bring an open blueprint up to date:', error);

/** How long a tab or a picture waits for the engine to say whether it can show a blueprint. */
const SHOW_LIMIT_MS = 10_000;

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
