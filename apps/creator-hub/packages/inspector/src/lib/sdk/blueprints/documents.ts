import type { Entity, IEngine } from '@dcl/ecs';

import type { LocalDataLayer } from '../../data-layer/host';
import { onHistoryApplied } from '../../tools/history';
import type { SdkContextValue } from '../context';
import { canStage } from '../stage';
import { findCopies, findCopy } from './copies';
import type { Place } from './document';
import { getPlace } from './document';
import { createDrafts } from './drafts';
import type { OpenDocument } from './open-document';
import { openDocument } from './open-document';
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
};

export const NO_DOCUMENTS: DocumentsState = { tabs: [], active: null };

/** What the creator is told. */
export type DocumentEvent =
  | { kind: 'saved'; name: string; updated: Entity[]; kept: string[] }
  /** It opened with the edits that were not saved when the editor closed. */
  | { kind: 'restored'; name: string; isOutdated: boolean }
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
};

type Entry = {
  document: OpenDocument;
  from: string | null;
  /** The version in its file, as far as is known. */
  onDisk: string | null;
  selection: Entity[];
};

export type Documents = ReturnType<typeof createDocuments>;

/** The blueprints that are open next to the scene, one of which can be on screen. */
export function createDocuments(options: Options) {
  const { scene, session, dataLayer, rendererEngine, onEvent, onActivate } = options;
  const entries = new Map<string, Entry>();
  const drafts = createDrafts(dataLayer.fs);
  const listeners = new Set<() => void>();
  let active: string | null = null;
  let sceneSelection: Entity[] = [];
  let state = NO_DOCUMENTS;

  const getName = ({ document }: Entry) =>
    getNames(document.sdk.engine).getOrNull(document.top)?.value ?? '';
  const refresh = () => {
    const tabs = [...entries].map(([id, entry]) => ({
      id,
      name: getName(entry),
      isDirty: entry.document.isDirty(),
      from: entry.from,
    }));
    if (active === state.active && JSON.stringify(tabs) === JSON.stringify(state.tabs)) return;
    state = { tabs, active };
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

  const activate = async (id: string | null) => {
    if (id === active) return;
    const before = getSdk();
    const selection = before.operations.getSelectedEntities();
    if (active === null) sceneSelection = selection;
    else getEntry(active).selection = selection;
    before.operations.updateSelectedEntity(before.engine.RootEntity);
    await before.operations.dispatch({ dirty: false });

    active = id;
    const entry = id === null ? null : getEntry(id);
    const document = entry?.document ?? null;
    scene.renderer.showStage?.(
      document && { root: document.stageRoot, top: document.top, sdk: document.sdk },
    );
    onActivate(document);
    refresh();

    const { operations, engine } = getSdk();
    const Names = getNames(engine);
    const kept = (entry ? entry.selection : sceneSelection).filter(entity => Names.has(entity));
    if (kept.length) operations.updateSelectedEntities(kept, 'replace');
    await operations.dispatch({ dirty: false });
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
    return [{ position: getMiddle(scene), rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: ONE }];
  };

  const open = async (id: string, top?: Entity) => {
    if (entries.has(id)) return activate(id);
    const blueprint = session.getState().blueprints.get(id);
    if (!blueprint) throw new Error('This blueprint is not in the scene');
    if (!canStage(scene.engine)) throw new Error('The scene is too big to open a blueprint in it');
    const { sceneRun } = scene.renderer;
    if (sceneRun?.isRunning()) await sceneRun.reset({ paused: true });
    const draft = await drafts.read(blueprint);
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
    entries.set(id, { document, from: active, onDisk: blueprint.revision, selection: [] });
    await activate(id);
    if (draft) {
      const isOutdated = draft.base !== blueprint.revision;
      onEvent({ kind: 'restored', name: blueprint.name, isOutdated });
    }
  };

  let isSaving = false;
  const save = async (id: string) => {
    const entry = getEntry(id);
    const { document } = entry;
    const blueprint = await document.build();
    isSaving = true;
    try {
      await session.save(blueprint);
    } finally {
      isSaving = false;
    }
    entry.onDisk = session.getState().blueprints.get(id)?.revision ?? null;
    document.setSaved(blueprint);
    if (!document.isDirty()) await drafts.remove(id);
    await followFiles();
    const { blueprints } = session.getState();
    const copies = findCopies(scene.engine).filter(
      ({ link }) => link.blueprint === id || contains(blueprints, link.blueprint, id),
    );
    const kept = copies
      .filter(({ link }) => link.overrides.length > 0)
      .map(({ top }) => getNames(scene.engine).getOrNull(top)?.value ?? '');
    onEvent({
      kind: 'saved',
      name: blueprint.name,
      updated: copies.map(({ top }) => top),
      kept,
    });
  };

  /** Brings the open blueprints up to date with the files, without losing what isn't saved. */
  const followFiles = async () => {
    const { blueprints } = session.getState();
    for (const [id, entry] of entries) {
      const { document } = entry;
      const blueprint = blueprints.get(id);
      if ((blueprint?.revision ?? null) !== entry.onDisk) {
        entry.onDisk = blueprint?.revision ?? null;
        if (blueprint && !document.isDirty()) await document.reload(blueprint);
        else {
          document.setSaved(blueprint ?? null);
          onEvent({ kind: 'conflict', name: getName(entry), isGone: !blueprint });
        }
      }
      await document.session.load();
    }
    refresh();
  };

  const close = async (id: string) => {
    const { document, from } = getEntry(id);
    const next = from !== null && entries.has(from) ? from : null;
    if (active === id) await activate(next);
    entries.delete(id);
    // What was opened from it goes back to where it would have.
    for (const entry of entries.values()) if (entry.from === id) entry.from = next;
    refresh();
    await drafts.remove(id);
    await document.close();
  };

  let blueprints = session.getState().blueprints;
  const stops = [
    session.subscribe(() => {
      const next = session.getState().blueprints;
      if (next === blueprints) return;
      blueprints = next;
      if (!isSaving && entries.size) void enqueue(followFiles).catch(reportError);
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
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Opens the blueprint in a tab, where its copy `top` is, or goes to the tab it is open in. */
    open: (id: string, top?: Entity) => enqueue(() => open(id, top)),
    activate: (id: string | null) => enqueue(() => activate(id)),
    save: (id: string) => enqueue(() => save(id)),
    /** Closes the tab with what isn't saved in it, and goes back to where it was opened from. */
    close: (id: string) => enqueue(() => close(id)),
    settle: () => enqueue(async () => {}),
    async dispose() {
      for (const stop of stops) stop();
      await enqueue(async () => {
        await activate(null);
        // The drafts stay: this is not the creator closing them.
        for (const { document } of entries.values()) await document.close();
        entries.clear();
        refresh();
      });
    },
  };
}

const reportError = (error: unknown) =>
  console.error('Failed to bring an open blueprint up to date:', error);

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
