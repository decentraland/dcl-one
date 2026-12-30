import type { Entity, Vector3Type } from '@dcl/ecs';

import { t } from '../../../i18n';
import type { FileSystemInterface } from '../../../data-layer/types';
import type { Documents } from '../documents';
import { copyLevel } from '../level';
import { readPicture } from '../pictures';
import type { LevelSession } from '../session';
import { contains } from '../sync';
import { createComparer } from './compare';
import type { CustomItem } from './custom-items';
import { convertCustomItem, listCustomItems, readThumbnail } from './custom-items';
import { LevelFilesError, nameOf } from './find-files';
import { findLost } from './find-lost';
import { createSceneReader, prepareIncoming } from './incoming';
import { gatherLevels, packLevel } from './package';
import type { Note, Records } from './records';
import { createRecords, NO_RECORDS } from './records';
import type { BrokenLevel, LibraryFs, MyLevel } from './store';
import { createStore, hasLibrary } from './store';

/** A custom item that can't be a level. Its files stay as they are. */
export type FailedItem = { id: string; name: string; reason: string };

export type MyLevelsState = {
  isLoaded: boolean;
  levels: ReadonlyMap<string, MyLevel>;
  /** The ones that can't be used. Each only holds up what is done with itself. */
  broken: readonly BrokenLevel[];
  failed: readonly FailedItem[];
  /** What to know about a level, by its id. */
  notes: ReadonlyMap<string, string>;
  /** The ones that the scene has too, and whether they are the same there. */
  isSame: ReadonlyMap<string, boolean>;
  /** Addresses of pictures, also of what can't be used, by its id or key. */
  pictures: ReadonlyMap<string, string>;
  /** Whether to say that the custom items are here now. */
  hasNotice: boolean;
  savesNewLevels: boolean;
};

export const NO_MY_LEVELS: MyLevelsState = {
  isLoaded: false,
  levels: new Map(),
  broken: [],
  failed: [],
  notes: new Map(),
  isSame: new Map(),
  pictures: new Map(),
  hasNotice: false,
  savesNewLevels: false,
};

export type SaveResult = {
  name: string;
  isUpdate: boolean;
  /** Files that the code names in a text. They stay behind, and it may not work without them. */
  named: string[];
  /** Files that weren't there. It is of use without them, but may not look right. */
  missing: string[];
};

export type PlaceResult = {
  top: Entity;
  /** The scene didn't have the level yet. */
  isNew: boolean;
  /** The scene had the level already, with other contents, so this is a copy of that one. */
  isOther: boolean;
  /** Files that My levels lacks too. It is of use without them, but may not look right. */
  missing: string[];
};

type Options = {
  fs: LibraryFs;
  session: LevelSession;
  documents: Pick<Documents, 'getState' | 'isDirty' | 'findUses' | 'replace' | 'setPicture'>;
  /** A picture for the card of the item, as a JPEG file. */
  drawThumbnail: (thumbnail: Uint8Array) => Promise<Uint8Array | null>;
};

export type MyLevels = ReturnType<typeof createMyLevels>;

export const LOST_REFERENCES_NOTE = t(
  'It pointed at an entity of the scene it was made in. Choose another one after you place it.',
);

const getNote = (missing: Iterable<string>, lostReferences = false): Note | null => {
  const names = [...new Set([...missing].map(nameOf))];
  if (!names.length && !lostReferences) return null;
  return { ...(lostReferences && { lostReferences }), ...(names.length && { missing: names }) };
};

const describeMissing = (names: string[]) =>
  t(
    '{count, plural, one {{files} was missing when it was saved, so it may not look right.} other {{files} were missing when it was saved, so it may not look right.}}',
    { count: names.length, files: names.join(', ') },
  );

const describeNote = (note: Note | string) => {
  if (typeof note === 'string') return note;
  const { lostReferences, missing } = note;
  return [lostReferences && LOST_REFERENCES_NOTE, missing && describeMissing(missing)]
    .filter(Boolean)
    .join(' ');
};

/** Leaves the editor time to draw and to answer between two items. */
const PAUSE_MS = 30;

export const canHaveMyLevels = (fs: FileSystemInterface): fs is LibraryFs => hasLibrary(fs);

const isEqual = (one: MyLevel, other: MyLevel) => {
  const toText = ({ hashes, ...level }: MyLevel) => JSON.stringify([level, [...hashes]]);
  return toText(one) === toText(other);
};

const describeProblem = (error: unknown) =>
  error instanceof LevelFilesError ? error.message : t('It could not be read. Try again');

/** The levels that all scenes of the user share, and what goes from there to the scene and back. */
export function createMyLevels({ fs, session, documents, drawThumbnail }: Options) {
  const store = createStore(fs);
  const records = createRecords(fs);
  const comparer = createComparer(fs);
  const readScene = createSceneReader(fs);
  const listeners = new Set<() => void>();
  let state = NO_MY_LEVELS;
  let known: Records = NO_RECORDS;
  let isDisposed = false;

  const setState = (next: Partial<MyLevelsState>) => {
    if (isDisposed) return;
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener();
  };
  const setKnown = (next: Records) => {
    known = next;
    const hasConverted = Object.values(next.items).some(({ isHidden }) => !isHidden);
    setState({
      notes: new Map(Object.entries(next.notes).map(([id, note]) => [id, describeNote(note)])),
      hasNotice: !next.isNoticeRead && (hasConverted || state.failed.length > 0),
      savesNewLevels: next.savesNewLevels,
    });
  };
  const getSceneLevels = () => session.getState().levels;

  // Edits wait for each other: each reads what the one before it wrote.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  const setPicture = (id: string, bytes: Uint8Array | null) => {
    if (isDisposed) return;
    const pictures = new Map(state.pictures);
    const before = pictures.get(id);
    if (before) URL.revokeObjectURL(before);
    pictures.delete(id);
    if (bytes) {
      pictures.set(
        id,
        URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' })),
      );
    }
    setState({ pictures });
  };

  const setLevel = async (level: MyLevel) => {
    setState({ levels: new Map(state.levels).set(level.id, level) });
    setPicture(level.id, await store.readPicture(level.folder).catch(() => null));
  };

  const setFailed = (id: string, item: FailedItem | null) => {
    const others = state.failed.filter(other => other.id !== id);
    setState({ failed: item ? [...others, item] : others });
  };

  const checkFound = <T>(level: T | null | undefined): T => {
    if (!level) throw new Error(t('This level is no longer in My levels'));
    return level;
  };

  let comparing = 0;
  let comparison: Promise<void> = Promise.resolve();
  /** Compares the ones that the scene has too. A later call takes over, and this one waits for it. */
  const compare = () => (comparison = runCompare(++comparing));
  const runCompare = async (turn: number): Promise<void> => {
    const levels = getSceneLevels();
    const isSame = new Map<string, boolean>();
    for (const level of state.levels.values()) {
      if (!levels.has(level.id)) continue;
      isSame.set(level.id, await comparer.isSame(levels, level));
      if (isDisposed) return;
      if (turn !== comparing) return comparison;
    }
    const isUnchanged =
      isSame.size === state.isSame.size &&
      [...isSame].every(([id, value]) => state.isSame.get(id) === value);
    if (!isUnchanged) setState({ isSame });
  };

  const load = async () => {
    const read = await store.read();
    // The same one again is no change, for whatever shows it or compares it.
    const levels = new Map(
      [...read.levels].map(([id, level]) => {
        const before = state.levels.get(id);
        return [id, before && isEqual(before, level) ? before : level];
      }),
    );
    const changed = [...levels.values()].filter(level => state.levels.get(level.id) !== level);
    const hasChanged = changed.length > 0 || levels.size !== state.levels.size;
    const gone = state.broken.filter(({ key }) => !read.broken.some(other => other.key === key));
    setState({ ...(hasChanged && { levels }), broken: read.broken, isLoaded: true });
    for (const { key } of gone) setPicture(key, null);
    const cards = [
      ...changed.map(({ id, folder }) => ({ key: id, folder })),
      ...read.broken.filter(({ key }) => !state.pictures.has(key)),
    ];
    await Promise.all(
      cards.map(async ({ key, folder }) =>
        setPicture(key, await store.readPicture(folder).catch(() => null)),
      ),
    );
    try {
      setKnown(await records.read());
    } catch (error) {
      // The levels are of use without it. `convertItems` needs it, and says so.
      console.error('Failed to read what became of the custom items:', error);
    }
  };

  const listItems = async () => {
    setKnown(await records.read());
    return await listCustomItems(fs, known.items);
  };

  /** So that the custom item that a level was, which is still there, doesn't come back. */
  const noteRemoved = async (isIt: (id: string) => boolean) => {
    if (Object.keys(known.items).some(isIt)) return;
    // Only a level that was an item is held up when the note can't be kept.
    const item = (await listCustomItems(fs, known.items)).find(({ id }) => isIt(id));
    if (!item) return;
    const { id, folder } = item;
    setKnown(await records.change(({ items }) => ({ items: { ...items, [id]: { folder } } })));
  };

  const setNote = (notes: Records['notes'], id: string, note: Note | null) => {
    const { [id]: _, ...others } = notes;
    return note ? { ...others, [id]: note } : others;
  };

  /** Makes a level of the item, or only notes that it is one when that failed before. */
  const convert = async (item: CustomItem) => {
    const { id, name, folder } = item;
    const thumbnail = await readThumbnail(fs, item).catch(() => null);
    const picture = thumbnail && (await drawThumbnail(thumbnail).catch(() => null));
    let note: Note | null = null;
    let isThere = false;
    try {
      isThere = await store.has(id);
      const { content, hasLostReferences } = await convertCustomItem(fs, item);
      note = getNote(content.found.missing.keys(), hasLostReferences);
      if (!isThere) {
        const pictures = new Map(picture ? [[id, picture]] : []);
        const level = await store.write(content, pictures, { isNew: true });
        setFailed(id, null);
        await setLevel(level);
      }
    } catch (error) {
      console.error(`Failed to make a level of the custom item "${name}":`, error);
      if (!isThere) {
        setFailed(id, { id, name, reason: describeProblem(error) });
        setPicture(id, picture);
        setKnown(known);
        return;
      }
    }
    if (isThere) {
      setFailed(id, null);
      if (!state.levels.has(id)) await load();
    }
    try {
      setKnown(
        await records.change(({ items, notes }) => ({
          items: { ...items, [id]: { folder } },
          notes: setNote(notes, id, note),
        })),
      );
    } catch (error) {
      // The level is there all the same. The next time the scene opens tries this again.
      console.error(`Failed to note that "${name}" is a level now:`, error);
    }
  };

  const getSource = (level: MyLevel) => ({
    id: level.id,
    levels: store.openLevels(level).levels,
    hashes: level.hashes,
    readFile: (path: string) => store.readFile(level, path),
  });

  const bringPictures = async (level: MyLevel, ids: Iterable<string>) => {
    for (const id of ids) {
      const inner = id === level.id ? undefined : id;
      const picture = await store.readPicture(level.folder, inner).catch(() => null);
      if (picture) await documents.setPicture(id, picture);
    }
  };

  /** Throws when one of the levels, or one that has it inside, is open with unsaved changes. */
  const checkSaved = async (ids: ReadonlySet<string>) => {
    const levels = getSceneLevels();
    for (const { id, name } of documents.getState().tabs) {
      const uses = [id, ...documents.findUses(id)];
      const isAffected = [...ids].some(other =>
        uses.some(used => used === other || contains(levels, used, other)),
      );
      if (!isAffected) continue;
      if (await documents.isDirty(id)) {
        throw new Error(
          t('{name} has changes that are not saved. Save or discard them first', { name }),
        );
      }
    }
  };

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      for (const url of state.pictures.values()) URL.revokeObjectURL(url);
      isDisposed = true;
      listeners.clear();
    },

    /** Reads them from disk. Another window can have changed them. */
    load: () => enqueue(load),
    compare,

    /** Makes a level of every custom item that isn't one yet, one after the other. */
    async convertItems(): Promise<void> {
      const items = await enqueue(listItems);
      for (const item of items) {
        if (isDisposed) return;
        await enqueue(async () => {
          const { id, folder } = item;
          if (isDisposed || known.items[id]?.folder === folder) return;
          if (!known.items[id]) return await convert(item);
          // Its folder has another name since.
          const moved = { ...known.items[id], folder };
          setKnown(await records.change(({ items }) => ({ items: { ...items, [id]: moved } })));
        });
        await new Promise(resolve => setTimeout(resolve, PAUSE_MS));
      }
    },

    /** Tries again what can't be used: an item, or a level by its key. Returns whether it can. */
    retry: (id: string) =>
      enqueue(async () => {
        const isIt = ({ key }: BrokenLevel) => key === id;
        if (state.broken.some(isIt)) {
          await load();
          return !state.broken.some(isIt);
        }
        const item = (await listItems()).find(other => other.id === id);
        if (item) await convert(item);
        else setFailed(id, null);
        return state.levels.has(id);
      }),

    /** Puts the card of an item away that can't become a level. */
    hide: (id: string) =>
      enqueue(async () => {
        const { folder } = (await listItems()).find(other => other.id === id) ?? {};
        const hidden = folder !== undefined && { [id]: { folder, isHidden: true } };
        const next = await records.change(({ items }) => ({ items: { ...items, ...hidden } }));
        setFailed(id, null);
        setKnown(next);
      }),

    closeNotice: () =>
      enqueue(async () => setKnown(await records.change(() => ({ isNoticeRead: true })))),

    setSavesNewLevels: (savesNewLevels: boolean) =>
      enqueue(async () => {
        if (known.savesNewLevels !== savesNewLevels) {
          setKnown(await records.change(() => ({ savesNewLevels })));
        }
      }),

    /** Saves a level of the scene for all scenes, or the changes to one that is there already. */
    save: (id: string): Promise<SaveResult> =>
      enqueue(async () => {
        // One that was made inside another level comes to the scene a moment later.
        if (!getSceneLevels().has(id)) await session.load();
        const levels = getSceneLevels();
        const gathered = gatherLevels(levels, id);
        await checkSaved(new Set(gathered.map(level => level.id)));
        const content = await packLevel(levels, id, readScene);
        const before = await store.findBefore(id);
        if (before) {
          for (const { path, before: files } of await findLost(before, content.found)) {
            const areThere = await Promise.all(
              files.map(file => store.hasFile(before.folder, file)),
            );
            if (areThere.includes(true))
              throw new LevelFilesError(t('{path} is missing', { path }));
          }
        }
        if (before?.name) {
          const { level: main } = copyLevel(content.main, { name: before.name });
          content.levels = content.levels.map(level => (level === content.main ? main : level));
          content.main = main;
        }
        const pictures = new Map<string, Uint8Array>();
        for (const level of gathered) {
          const picture =
            (await readPicture(fs, level.id).catch(() => null)) ??
            (before &&
              (await store
                .readPicture(before.folder, level.id === id ? undefined : level.id)
                .catch(() => null)));
          if (picture) pictures.set(level.id, picture);
        }
        await setLevel(await store.write(content, pictures));
        // One that was damaged has a card of its own until now.
        setState({ broken: state.broken.filter(({ folder }) => folder !== before?.folder) });
        const note = getNote(content.found.missing.keys());
        if (JSON.stringify(note) !== JSON.stringify(known.notes[id] ?? null)) {
          await records
            .change(({ notes }) => ({ notes: setNote(notes, id, note) }))
            .then(setKnown)
            // The level is saved all the same.
            .catch(error => console.error('Failed to keep the note of a level:', error));
        }
        await compare();
        return {
          name: content.main.name,
          isUpdate: !!before,
          named: [...content.found.named].filter(path => !content.found.files.has(path)),
          missing: [...content.found.missing.keys()],
        };
      }),

    /**
     * Places a copy in the scene, which gets the level first when it lacks it. `findPosition` runs
     * once the edits before are done, so that it sees what they placed.
     */
    place: (
      id: string,
      findPosition: () => Promise<Vector3Type>,
      parent?: Entity,
    ): Promise<PlaceResult> =>
      enqueue(async () => {
        const level = checkFound(await store.find(id));
        const before = new Set(getSceneLevels().keys());
        let missing: string[] = [];
        const top = await session.placeIncoming(
          id,
          async levels => {
            const incoming = await prepareIncoming(getSource(level), levels, fs);
            ({ missing } = incoming);
            return incoming;
          },
          await findPosition(),
          parent,
        );
        await bringPictures(
          level,
          [...getSceneLevels().keys()].filter(other => !before.has(other)),
        );
        await compare();
        const isNew = !before.has(id);
        return {
          top,
          isNew,
          isOther: !isNew && state.isSame.get(id) === false,
          missing: isNew ? missing : [],
        };
      }),

    /** The other levels that the scene has and that `get` would change too. */
    findChangedAlong(id: string): string[] {
      const levels = getSceneLevels();
      const { inner } = checkFound(state.levels.get(id));
      return inner.flatMap(file => levels.get(file.id)?.name ?? []);
    },

    /**
     * Gives the level of the scene, and all its copies, the version of My levels. Returns the files
     * that this one lacks.
     */
    get: (id: string): Promise<string[]> =>
      enqueue(async () => {
        const level = checkFound(await store.find(id));
        const ids = new Set([id, ...level.inner.map(file => file.id)]);
        await checkSaved(ids);
        let missing: string[] = [];
        await documents.replace(async levels => {
          const incoming = await prepareIncoming(getSource(level), levels, fs, {
            isReplacing: true,
          });
          ({ missing } = incoming);
          return incoming;
        });
        await bringPictures(level, ids);
        await compare();
        return missing;
      }),

    rename: (id: string, name: string) =>
      enqueue(async () => setLevel(checkFound(await store.rename(id, name)))),

    /** Moves a level to the trash of the system, by its id, or its key when it can't be used. */
    remove: (id: string) =>
      enqueue(async () => {
        const broken = state.broken.find(({ key }) => key === id);
        await noteRemoved(other => (broken ? store.isOf(broken, other) : other === id));
        await (broken ? store.removeFolder(broken.folder) : store.remove(id));
        const levels = new Map(state.levels);
        levels.delete(id);
        setState({ levels, broken: state.broken.filter(other => other !== broken) });
        setPicture(id, null);
        // What else there was of it shows now.
        await load();
      }),
  };
}
