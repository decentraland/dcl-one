import type { Entity, Vector3Type } from '@dcl/ecs';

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
import { createSceneReader, prepareIncoming } from './incoming';
import type { LevelPackage } from './package';
import { gatherLevels, packLevel } from './package';
import type { Records } from './records';
import { createRecords, NO_RECORDS } from './records';
import type { LibraryFs, MyLevel, MyLevels as Listed } from './store';
import { createStore, hasLibrary } from './store';

/** A custom item that can't be a level. Its files stay as they are. */
export type FailedItem = { id: string; name: string; reason: string };

export type MyLevelsState = {
  isLoaded: boolean;
  levels: ReadonlyMap<string, MyLevel>;
  /** The folders that can't be used, with the reason. */
  problems: Listed['problems'];
  failed: readonly FailedItem[];
  /** What to know about a level, by its id. */
  notes: ReadonlyMap<string, string>;
  /** The ones that the scene has too, and whether they are the same there. */
  isSame: ReadonlyMap<string, boolean>;
  /** Addresses of pictures, of failed items too. */
  pictures: ReadonlyMap<string, string>;
  /** Whether to say that the custom items are here now. */
  hasNotice: boolean;
  savesNewLevels: boolean;
};

export const NO_MY_LEVELS: MyLevelsState = {
  isLoaded: false,
  levels: new Map(),
  problems: [],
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
};

type Options = {
  fs: LibraryFs;
  session: LevelSession;
  documents: Pick<Documents, 'getState' | 'isDirty' | 'replace' | 'setPicture'>;
  /** A picture for the card of the item, as a JPEG file. */
  drawThumbnail: (thumbnail: Uint8Array) => Promise<Uint8Array | null>;
};

export type MyLevels = ReturnType<typeof createMyLevels>;

export const LOST_REFERENCES_NOTE =
  'It pointed at an entity of the scene it was made in. Choose another one after you place it.';

const describeMissing = (missing: Iterable<string>) => {
  const names = [...new Set([...missing].map(nameOf))];
  if (!names.length) return '';
  const verb = names.length === 1 ? 'was' : 'were';
  return `${names.join(', ')} ${verb} missing when it was saved, so it may not look right.`;
};

/** Throws when a file is missing that the version from before has: that one is better. */
function checkNothingLost(before: MyLevel, { files, found }: LevelPackage) {
  const count = (paths: Iterable<string>, name: string) =>
    [...paths].filter(path => nameOf(path) === name).length;
  const lost = [...found.missing].filter(path => {
    const name = nameOf(path);
    return count(before.hashes.keys(), name) > count(files.keys(), name);
  });
  if (!lost.length) return;
  throw new LevelFilesError(`${lost.join(' and ')} ${lost.length === 1 ? 'is' : 'are'} missing`);
}

/** Leaves the editor time to draw and to answer between two items. */
const PAUSE_MS = 30;

export const canHaveMyLevels = (fs: FileSystemInterface): fs is LibraryFs => hasLibrary(fs);

const isEqual = (one: MyLevel, other: MyLevel) => {
  const toText = ({ hashes, ...level }: MyLevel) => JSON.stringify([level, [...hashes]]);
  return toText(one) === toText(other);
};

const describeProblem = (error: unknown) =>
  error instanceof LevelFilesError ? error.message : 'It could not be read. Try again';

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
      notes: new Map(Object.entries(next.notes)),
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
    setPicture(level.id, await store.readPicture(level).catch(() => null));
  };

  const setFailed = (id: string, item: FailedItem | null) => {
    const others = state.failed.filter(other => other.id !== id);
    setState({ failed: item ? [...others, item] : others });
  };

  const checkFound = <T>(level: T | null | undefined): T => {
    if (!level) throw new Error('This level is no longer in My levels');
    return level;
  };

  let comparing = 0;
  /** Compares the ones that the scene has too. Another call takes over from this one. */
  const compare = async () => {
    const turn = ++comparing;
    const levels = getSceneLevels();
    const isSame = new Map<string, boolean>();
    for (const level of state.levels.values()) {
      if (!levels.has(level.id)) continue;
      isSame.set(level.id, await comparer.isSame(levels, level));
      if (turn !== comparing || isDisposed) return;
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
    setState({ ...(hasChanged && { levels }), problems: read.problems, isLoaded: true });
    await Promise.all(
      changed.map(async level =>
        setPicture(level.id, await store.readPicture(level).catch(() => null)),
      ),
    );
    setKnown(await records.read());
  };

  const listItems = async () => {
    setKnown(await records.read());
    return await listCustomItems(fs, known.items);
  };

  const setNote = (notes: Records['notes'], id: string, note: string) => {
    const { [id]: _, ...others } = notes;
    return note ? { ...others, [id]: note } : others;
  };

  /** Makes a level of the item, or only notes that it is one when that failed before. */
  const convert = async (item: CustomItem) => {
    const { id, name, folder } = item;
    const thumbnail = await readThumbnail(fs, item).catch(() => null);
    const picture = thumbnail && (await drawThumbnail(thumbnail).catch(() => null));
    let note = '';
    try {
      const { content, hasLostReferences } = await convertCustomItem(fs, item);
      note = [hasLostReferences && LOST_REFERENCES_NOTE, describeMissing(content.found.missing)]
        .filter(Boolean)
        .join(' ');
      if (!state.levels.has(id)) {
        const pictures = new Map(picture ? [[id, picture]] : []);
        const level = await store.write(content, pictures, { isNew: true });
        setFailed(id, null);
        await setLevel(level);
      }
    } catch (error) {
      console.error(`Failed to make a level of the custom item "${name}":`, error);
      if (!state.levels.has(id)) {
        setFailed(id, { id, name, reason: describeProblem(error) });
        setPicture(id, picture);
        setKnown(known);
        return;
      }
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
      const picture = await store.readPicture(level, id).catch(() => null);
      if (picture) await documents.setPicture(id, picture);
    }
  };

  /** Throws when one of the levels, or one that has it inside, is open with unsaved changes. */
  const checkSaved = async (ids: ReadonlySet<string>) => {
    const levels = getSceneLevels();
    for (const { id, name } of documents.getState().tabs) {
      if (![...ids].some(other => id === other || contains(levels, id, other))) continue;
      if (await documents.isDirty(id)) {
        throw new Error(`${name} has changes that are not saved. Save or discard them first`);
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

    /** Tries an item again that could not become a level. Returns whether it is one now. */
    retry: (id: string) =>
      enqueue(async () => {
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
        const before = await store.find(id);
        if (before) {
          checkNothingLost(before, content);
          const { level: main } = copyLevel(content.main, { name: before.name });
          content.levels = content.levels.map(level => (level === content.main ? main : level));
          content.main = main;
        }
        const pictures = new Map<string, Uint8Array>();
        for (const level of gathered) {
          const picture =
            (await readPicture(fs, level.id).catch(() => null)) ??
            (before && (await store.readPicture(before, level.id).catch(() => null)));
          if (picture) pictures.set(level.id, picture);
        }
        await setLevel(await store.write(content, pictures));
        const note = describeMissing(content.found.missing);
        if (note !== (known.notes[id] ?? '')) {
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
          missing: [...content.found.missing],
        };
      }),

    /** Places a copy in the scene, which gets the level first when it lacks it. */
    place: (id: string, position: Vector3Type, parent?: Entity): Promise<PlaceResult> =>
      enqueue(async () => {
        const level = checkFound(await store.find(id));
        const before = new Set(getSceneLevels().keys());
        const top = await session.placeIncoming(
          id,
          levels => prepareIncoming(getSource(level), levels, fs),
          position,
          parent,
        );
        await bringPictures(
          level,
          [...getSceneLevels().keys()].filter(other => !before.has(other)),
        );
        await compare();
        const isNew = !before.has(id);
        return { top, isNew, isOther: !isNew && state.isSame.get(id) === false };
      }),

    /** The other levels that the scene has and that `get` would change too. */
    findChangedAlong(id: string): string[] {
      const levels = getSceneLevels();
      const { inner } = checkFound(state.levels.get(id));
      return inner.flatMap(file => levels.get(file.id)?.name ?? []);
    },

    /** Gives the level of the scene, and all its copies, the version of My levels. */
    get: (id: string): Promise<void> =>
      enqueue(async () => {
        const level = checkFound(await store.find(id));
        const ids = new Set([id, ...level.inner.map(file => file.id)]);
        await checkSaved(ids);
        await documents.replace(levels =>
          prepareIncoming(getSource(level), levels, fs, { isReplacing: true }),
        );
        await bringPictures(level, ids);
        await compare();
      }),

    rename: (id: string, name: string) =>
      enqueue(async () => setLevel(checkFound(await store.rename(id, name)))),

    /** Moves it to the trash of the system. The scenes that have it keep it. */
    remove: (id: string) =>
      enqueue(async () => {
        // First, or the custom item that it was, which is still there, would come back.
        const { folder } = (await listItems()).find(item => item.id === id) ?? {};
        if (folder !== undefined && !known.items[id]) {
          setKnown(
            await records.change(({ items }) => ({ items: { ...items, [id]: { folder } } })),
          );
        }
        await store.remove(id);
        const levels = new Map(state.levels);
        levels.delete(id);
        setState({ levels });
        setPicture(id, null);
      }),
  };
}
