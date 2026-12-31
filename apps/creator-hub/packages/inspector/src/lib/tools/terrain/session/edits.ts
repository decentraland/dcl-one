import type { Coords } from '../field';
import { CELL_HAND, TerrainField, parcelKey } from '../field';
import { quantizeHeight, sourcePath } from '../codec';
import type { ScatterCopy } from '../codec';
import type { ScatterCopies } from '../scatter';
import { scatterKey } from './state';
import type { SaveSnapshot, SaveWhat, Shared } from './shared';

/** The ground and the copies on it at one moment. */
export type Ground = { field: TerrainField; copies: ScatterCopies };

/** Copies of one model a stroke changed on one parcel. */
export type ScatterPair = { parcel: Coords; index: number };

/**
 * A stroke or ramp the scene's files don't hold yet: the ground before and after it, so it
 * can be made again on ground read from the scene meanwhile (a failed save, an undo).
 */
export type GroundEdit = {
  before: Ground;
  /** Null while the stroke is still held: the ground is then as the session has it. */
  after: Ground | null;
  parcels: Map<string, Coords>;
  pairs: ScatterPair[];
  /** The ids its layer and model numbers stand for. */
  layers: string[];
  models: string[];
  /** Parcels whose file holds this edit already: a later save wrote the ground as it was then. */
  written: Set<string>;
  /** Parcels whose file holds only the stroke's first part, with the ground saved there. */
  begun: Map<string, { parcel: Coords; field: TerrainField }>;
  what: SaveWhat;
  snapshot: SaveSnapshot | undefined;
};

const copyCopies = (copies: ScatterCopies): ScatterCopies =>
  new Map([...copies].map(([key, list]) => [key, list.slice()]));

/** The same grid as `like`, holding `field`'s ground. */
function onGridOf(field: TerrainField, like: TerrainField): TerrainField {
  const same =
    field.cellSize === like.cellSize &&
    field.columns === like.columns &&
    field.rows === like.rows &&
    field.xOf(0) === like.xOf(0) &&
    field.zOf(0) === like.zOf(0);
  if (same) return field;
  const next = new TerrainField(like.layout, undefined, like.cellSize);
  next.resampleFrom(field);
  return next;
}

/** The ground an edit is told from: the one before it, with what of it the files hold already. */
function startOf(edit: GroundEdit): TerrainField {
  if (edit.begun.size === 0) return edit.before.field;
  const start = edit.before.field.clone();
  for (const { parcel, field } of edit.begun.values()) copyParcel(field, start, parcel);
  return start;
}

const clampByte = (value: number) => Math.min(255, Math.max(0, value));

/**
 * Make an edit again on `field`. Heights and grass move by as much as the edit moved them, so
 * it leaves no step where it lay over an edit the scene no longer has; the rest is set.
 */
function redoGround(edit: GroundEdit, after: TerrainField, field: TerrainField, layers: string[]) {
  const from = onGridOf(startOf(edit), field);
  const to = onGridOf(after, field);
  const covers = (parcels: Coords[]) => {
    const keys = parcels.map(parcelKey).filter(key => edit.parcels.has(key));
    return keys.length > 0 && !keys.some(key => edit.written.has(key));
  };

  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.columns; col++) {
      const i = field.index(col, row);
      const moved = to.heights[i] - from.heights[i];
      const tint = i * 3;
      const tinted =
        to.tint[tint] !== from.tint[tint] ||
        to.tint[tint + 1] !== from.tint[tint + 1] ||
        to.tint[tint + 2] !== from.tint[tint + 2];
      if ((moved === 0 && !tinted) || !covers(field.parcelsOfVertex(col, row))) continue;
      if (moved !== 0) {
        field.heights[i] = quantizeHeight(field.heights[i] + moved, field.maxHeight);
      }
      if (tinted) field.tint.set(to.tint.subarray(tint, tint + 3), tint);
    }
  }

  // The scene read again may have other layers: a layer it lacks paints nothing.
  const layerNow = edit.layers.map(id => layers.indexOf(id));
  for (let row = 0; row < field.cellRows; row++) {
    for (let col = 0; col < field.cellColumns; col++) {
      const i = field.cellIndex(col, row);
      const painted = to.paint[i] !== from.paint[i];
      let flags = to.flags[i] ^ from.flags[i];
      const grown = to.grass[i] - from.grass[i];
      if ((!painted && flags === 0 && grown === 0) || !covers([field.parcelOfCell(col, row)])) {
        continue;
      }
      if (painted) {
        const layer = layerNow[to.paint[i]] ?? -1;
        if (layer >= 0) field.paint[i] = layer;
        else flags &= ~CELL_HAND;
      }
      field.flags[i] = (field.flags[i] & ~flags) | (to.flags[i] & flags);
      field.grass[i] = clampByte(field.grass[i] + grown);
    }
  }
}

/** Place and erase an edit's copies again among `copies`, each at most once. */
function redoCopies(edit: GroundEdit, after: ScatterCopies, copies: ScatterCopies, now: string[]) {
  // Files round a copy's numbers, so one read back is told by its rounded place.
  const nameOf = (id: string | undefined, copy: ScatterCopy) =>
    `${id}|${Math.fround(copy.x)},${Math.fround(copy.z)}`;
  const known = (copy: ScatterCopy) => nameOf(edit.models[copy.model], copy);
  for (const key of new Set(edit.pairs.map(pair => parcelKey(pair.parcel)))) {
    const from = new Set((edit.before.copies.get(key) ?? []).map(known));
    const to = after.get(key) ?? [];
    const kept = new Set(to.map(known));
    const list = (copies.get(key) ?? []).filter(copy => {
      const name = nameOf(now[copy.model], copy);
      return !from.has(name) || kept.has(name);
    });
    const there = new Set(list.map(copy => nameOf(now[copy.model], copy)));
    for (const copy of to) {
      const name = known(copy);
      const model = now.indexOf(edit.models[copy.model]);
      if (from.has(name) || there.has(name) || model < 0) continue;
      list.push({ ...copy, model });
    }
    copies.set(key, list);
  }
}

/** The terrain session's edits not saved yet, kept across the scene being read again. */
export function installEdits(shared: Shared): void {
  const { ctx } = shared;

  shared.heldEdit = null;

  shared.waitingEdits = [];

  shared.groundChanges = 0;

  /** The saved ground each parcel file was made from, to tell which edits it holds. */
  const savedAs = new WeakMap<Uint8Array, { snapshot: SaveSnapshot; parcel: Coords }>();

  const layerIds = () => shared.settings.layers.map(l => l.id);
  const modelIds = () => shared.settings.scatter.map(m => m.id);

  const groundNow = (): Ground => ({
    field: shared.field!.clone(),
    copies: copyCopies(shared.scatterCopies),
  });

  /** Remember the ground as it is before an edit changes it. */
  const beginEdit = (): GroundEdit => ({
    before: groundNow(),
    after: null,
    parcels: new Map(),
    pairs: [],
    layers: layerIds(),
    models: modelIds(),
    written: new Set(),
    begun: new Map(),
    what: {},
    snapshot: undefined,
  });

  /** Freeze what the edit's save writes: the creator may start the next before it is saved. */
  const freeze = (edit: GroundEdit) => {
    if (!shared.field || shared.root === null) return;
    if (edit.what.scatterModels) {
      const scatterModels = new Map<string, Set<number>>();
      for (const { parcel, index } of edit.pairs) {
        const key = parcelKey(parcel);
        scatterModels.set(key, (scatterModels.get(key) ?? new Set()).add(index));
      }
      edit.what = { ...edit.what, scatterModels };
    }
    edit.snapshot = shared.snapshotSave([...edit.parcels.values()], edit.what);
    edit.after = { field: edit.snapshot.field, copies: copyCopies(shared.scatterCopies) };
    edit.layers = layerIds();
    edit.models = modelIds();
  };

  /** Point an edit's pairs at the models' numbers now; the pairs of models gone are dropped. */
  const renumberPairs = (edit: GroundEdit, models: string[]) => {
    edit.pairs = edit.pairs
      .map(({ parcel, index }) => ({ parcel, index: models.indexOf(edit.models[index]) }))
      .filter(({ index }) => index >= 0);
    edit.models = models;
  };

  const keepStrokePairs = (held: GroundEdit) => {
    shared.strokeScatter = new Map(
      held.pairs.map(pair => [`${parcelKey(pair.parcel)}|${pair.index}`, pair]),
    );
  };

  /**
   * Change the live ground from a queued action. The ground a held stroke started from changes
   * the same way, so what tells the two apart stays the stroke alone.
   */
  const changeGround = <T>(change: (ground: Ground) => T): T => {
    const live: Ground = { field: shared.field!, copies: shared.scatterCopies };
    const result = change(live);
    shared.field = live.field;
    shared.groundChanges++;
    const held = shared.heldEdit;
    if (held) {
      change(held.before);
      // The parts of it in the files change too, apart: an older stroke's save may still undo them.
      for (const [key, { parcel, field }] of held.begun) {
        const begun: Ground = { field: field.clone(), copies: copyCopies(held.before.copies) };
        change(begun);
        held.begun.set(key, { parcel, field: begun.field });
      }
      held.layers = layerIds();
      held.pairs = [...shared.strokeScatter.values()];
      renumberPairs(held, modelIds());
      keepStrokePairs(held);
    }
    return result;
  };

  /** Queue the save of an edit just made; `done` follows once it is saved. */
  const saveEdit = (edit: GroundEdit, done: (edit: GroundEdit) => Promise<void> | void) => {
    freeze(edit);
    shared.waitingEdits.push(edit);
    return shared.enqueue(async () => {
      // From here on it is saved or, when that fails, gone with the rest of the failed save.
      shared.waitingEdits = shared.waitingEdits.filter(e => e !== edit);
      const parcels = [...edit.parcels.values()];
      const saved = await shared.saveParcels(parcels, edit.what, edit.snapshot);
      if (shared.modelPreview() && edit.what.ground !== false) shared.modelDirty.clear();
      await shared.commit(saved);
      await done(edit);
    });
  };

  const noteGroundFile = (bytes: Uint8Array, snapshot: SaveSnapshot, parcel: Coords) =>
    void savedAs.set(bytes, { snapshot, parcel });

  /** Note which edits the parcel files just written hold. */
  const noteWritten = (files: Uint8Array[]) => {
    for (const bytes of files) {
      const saved = savedAs.get(bytes);
      if (!saved) continue;
      const { snapshot, parcel } = saved;
      const key = parcelKey(parcel);
      for (const edit of shared.waitingEdits) {
        if (snapshot.edits.has(edit)) edit.written.add(key);
        else edit.written.delete(key);
      }
      // A stroke held when the ground was saved goes on from the part of it the file has.
      for (const edit of [...shared.waitingEdits, shared.heldEdit]) {
        if (edit && edit === snapshot.held) edit.begun.set(key, { parcel, field: snapshot.field });
        else edit?.begun.delete(key);
      }
    }
  };

  /** After a failed save: note the parcel files that reached the scene all the same. */
  const noteLanded = async (files: Record<string, Uint8Array>) => {
    if (shared.waitingEdits.length === 0 && !shared.heldEdit) return;
    const landed: Uint8Array[] = [];
    for (const bytes of Object.values(files)) {
      const saved = savedAs.get(bytes);
      if (!saved) continue;
      const there = await ctx.files.read(sourcePath(saved.parcel));
      if (there?.length === bytes.length && there.every((b, i) => b === bytes[i]))
        landed.push(bytes);
    }
    noteWritten(landed);
  };

  /** Make one edit again on the ground just read, and remember that ground as the one before it. */
  const redo = (edit: GroundEdit, after: Ground) => {
    const before = groundNow();
    const models = modelIds();
    redoGround(edit, after.field, shared.field!, layerIds());
    redoCopies(edit, after.copies, shared.scatterCopies, models);
    renumberPairs(edit, models);
    for (const { parcel } of edit.pairs) shared.scatterDirty.set(parcelKey(parcel), parcel);
    edit.before = before;
    edit.layers = layerIds();
    edit.written.clear();
    edit.begun.clear();
    shared.touchAll();
  };

  /**
   * Take the ground and copies just read from the scene, with the edits not saved yet made on
   * them again: their saves are still to come, and the ground must show what those write.
   */
  const takeGround = (field: TerrainField, copies: ScatterCopies) => {
    const held = shared.heldEdit;
    const live = held && shared.field ? groundNow() : null;
    shared.field = field;
    shared.scatterCopies = copies;
    shared.scatterDirty.clear();
    shared.touchAll();
    // Back one by one: what each one's save writes holds it and those before it, no later one.
    const waiting = shared.waitingEdits;
    shared.waitingEdits = [];
    shared.heldEdit = null;
    for (const edit of waiting) {
      if (edit.after) redo(edit, edit.after);
      freeze(edit);
      shared.waitingEdits.push(edit);
    }
    shared.heldEdit = held;
    if (held && live) {
      // Before the stroke is back: its own slopes and paint must not mask it.
      shared.readStrokeMasks();
      held.parcels = new Map(shared.strokeDirty);
      held.pairs = [...shared.strokeScatter.values()];
      redo(held, live);
      keepStrokePairs(held);
    } else if (held) {
      // The ground was lost to a failed load, and the stroke so far with it: it goes on from here.
      Object.assign(held, { before: groundNow(), layers: layerIds(), models: modelIds() });
      held.begun.clear();
    }
    shared.strokeWet = null;
    drawAgain(held && live ? [...shared.waitingEdits, held] : shared.waitingEdits);
  };

  /** Draw the previews of edits still to be saved, which reading the scene took away. */
  const drawAgain = (edits: GroundEdit[]) => {
    const ground = new Map<string, Coords>();
    const pairs = new Map<string, ScatterPair>();
    for (const edit of edits) {
      const looks = edit === shared.heldEdit ? strokeShapesGround() : edit.what.ground !== false;
      if (looks) for (const [key, parcel] of edit.parcels) ground.set(key, parcel);
      for (const pair of edit.pairs) {
        const model = shared.settings.scatter[pair.index];
        if (model) pairs.set(scatterKey(pair.parcel, model.id), pair);
      }
    }
    if (shared.modelPreview()) {
      shared.dropModelPreviews(ground);
      if (ground.size > 0) shared.queueModelPreview(ground.values());
    } else shared.drawPreview(ground.values());
    if (ctx.surface?.instancing && pairs.size > 0) {
      shared.showLiveScatter(pairs.values());
      shared.strokeWet = null;
    }
  };

  const strokeShapesGround = () => shared.strokeMode !== 'scatter' && !shared.strokeLocks;

  Object.assign(shared, {
    beginEdit,
    saveEdit,
    changeGround,
    noteGroundFile,
    noteWritten,
    noteLanded,
    takeGround,
  } satisfies Partial<Shared>);
}

/** Copy a parcel's ground between two fields of one grid; other grids are left alone. */
function copyParcel(from: TerrainField, to: TerrainField, parcel: Coords): void {
  if (onGridOf(from, to) !== from) return;
  const { col, row } = from.parcelOrigin(parcel);
  const n = from.cellsPerParcel;
  for (let j = 0; j <= n; j++) {
    const start = from.index(col, row + j);
    const end = start + n + 1;
    to.heights.set(from.heights.subarray(start, end), start);
    to.tint.set(from.tint.subarray(start * 3, end * 3), start * 3);
  }
  for (let j = 0; j < n; j++) {
    const start = from.cellIndex(col, row + j);
    for (const plane of ['paint', 'flags', 'grass'] as const) {
      to[plane].set(from[plane].subarray(start, start + n), start);
    }
  }
}
