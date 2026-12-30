import { Transform } from '@dcl/ecs';

import type { FileSystemInterface } from '../../../data-layer/types';
import { hashBytes } from '../../../utils/hash';
import { isSafeResourcePath } from '../../../utils/path-utils';
import type { LevelInstanceComponent } from '../../components';
import type { LevelFile } from '../format';
import { FILE_NAME, parseLevelFile, toSlug } from '../format';
import type { Level } from '../level';
import { copyLevel, openLevel, saveLevel } from '../level';
import { LEVEL_INSTANCE } from '../links';
import type { LevelPackage } from './package';

/** The host leads this folder to one that all scenes of the user share. */
export const LIBRARY_DIR = '~my-levels';
const PICTURE_NAME = 'picture.jpg';
const MANIFEST_NAME = 'files.json';
const FILES_DIR = 'files';
const LEVELS_DIR = 'levels';

/**
 * A level is written in a folder of the first kind and then moved to its place, and the version it
 * takes the place of waits in one of the second. No level has a folder with such a name.
 */
const NEW_PREFIX = '~new-';
const OLD_PREFIX = '~old-';
/** What another window left behind. A younger one can still be at work. */
const LEFTOVER_AGE_MS = 60 * 60 * 1000;

export type LibraryFs = FileSystemInterface & Required<Pick<FileSystemInterface, 'move' | 'trash'>>;

/** Whether the host has the folder, and what it takes to change it safely. */
export const hasLibrary = (fs: FileSystemInterface | undefined): fs is LibraryFs =>
  !!fs?.move && !!fs.trash;

/** A level that all scenes can get, as it is in its folder. */
export type MyLevel = {
  id: string;
  name: string;
  folder: string;
  /** How many parts it has. */
  parts: number;
  file: LevelFile;
  /** The levels that came along with it. */
  inner: LevelFile[];
  /** The hash of each file, by its path in the folder of the files. */
  hashes: ReadonlyMap<string, string>;
};

export type MyLevels = {
  levels: ReadonlyMap<string, MyLevel>;
  /** The folders that can't be used, with the reason. */
  problems: { folder: string; message: string }[];
};

const encode = (text: string) => Buffer.from(new TextEncoder().encode(text));
// The host hands over plain bytes, whose `toString` is not their text.
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** As `getPartNames` has them: what is in the level, with one inside it as one part. */
function countParts({ composite }: LevelFile): number {
  const getData = (component: string) =>
    composite.components.find(({ name }) => name === component)?.data ?? {};
  const inside = new Set<number>();
  for (const [top, entry] of Object.entries(getData(LEVEL_INSTANCE))) {
    const { parts } = (entry as { json: LevelInstanceComponent }).json;
    for (const { entity } of parts) if (entity !== Number(top)) inside.add(entity);
  }
  const count = Object.keys(getData(Transform.componentName)).length;
  return Math.max(count - 1 - inside.size, 1);
}

const toSafeName = (id: string) => id.replace(/[^\w-]/g, '_');

const getTemporaryName = (prefix: string) =>
  `${prefix}${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

const isLeftover = (name: string) => {
  const time = Number(/^~(?:new|old)-(\d+)-/.exec(name)?.[1]);
  return time > 0 && Date.now() - time > LEFTOVER_AGE_MS;
};

function parseManifest(text: string): Map<string, string> {
  const { files } = JSON.parse(text) as { files: Record<string, string> };
  const hashes = new Map(Object.entries(files));
  for (const path of hashes.keys()) {
    if (!isSafeResourcePath(path)) throw new Error(`"${path}" is not in its folder`);
  }
  return hashes;
}

/** What is in a folder, which is nothing when it isn't there. Throws when that can't be told. */
export async function listFolder(fs: FileSystemInterface, path: string) {
  try {
    return await fs.readdir(path);
  } catch (error) {
    if (!(await fs.existFile(path))) return [];
    throw error;
  }
}

/** It is there, but something keeps it from being read, which can be over in a moment. */
class UnreadableError extends Error {
  constructor(folder: string, cause: unknown) {
    super(`“${folder}” of My levels can’t be read. Try again`, { cause });
  }
}

export type LevelStore = ReturnType<typeof createStore>;

/** The levels of the user on disk. Another window can change them at any time. */
export function createStore(fs: LibraryFs) {
  /** The level of each folder, as it was last read. */
  const known = new Map<string, string>();
  const pathOf = (...names: string[]) => [LIBRARY_DIR, ...names].join('/');

  const list = (path: string) => listFolder(fs, path);

  const removeTree = async (path: string) => {
    for (const { name, isDirectory } of await list(path)) {
      if (isDirectory) await removeTree(`${path}/${name}`);
      else await fs.rm(`${path}/${name}`);
    }
    await fs.rmdir(path);
  };
  /** What stays behind is not listed, and gone later. */
  const tidy = async (folder: string) => {
    const path = pathOf(folder);
    try {
      if (!(await fs.existFile(path))) return;
      // The host deletes no hidden files, such as the ones that a file manager makes.
      await removeTree(path).catch(() => fs.trash(path));
    } catch (error) {
      console.warn(`Failed to delete "${folder}" of My levels:`, error);
    }
  };

  const readText = async (folder: string, ...names: string[]): Promise<string> => {
    try {
      return decode(await fs.readFile(pathOf(folder, ...names)));
    } catch (error) {
      throw new UnreadableError(folder, error);
    }
  };

  const readFolder = async (folder: string): Promise<MyLevel> => {
    const file = parseLevelFile(await readText(folder, FILE_NAME));
    const hashes = parseManifest(await readText(folder, MANIFEST_NAME));
    const inner = await Promise.all(
      (await list(pathOf(folder, LEVELS_DIR)))
        .filter(({ isDirectory }) => isDirectory)
        .map(async ({ name }) =>
          parseLevelFile(await readText(folder, LEVELS_DIR, name, FILE_NAME)),
        ),
    );
    known.set(folder, file.id);
    return { id: file.id, name: file.name, folder, parts: countParts(file), file, inner, hashes };
  };

  const listFolders = async () =>
    (await list(LIBRARY_DIR))
      .filter(({ isDirectory, name }) => isDirectory && !name.startsWith('.'))
      .map(({ name }) => name)
      .sort();

  /** The id of the level in a folder, or null when there is none in it that can be used. */
  const readId = async (folder: string): Promise<string | null> => {
    let text: string;
    try {
      text = await readText(folder, FILE_NAME);
    } catch (error) {
      // Another window can have moved it just now.
      const isThere = (await list(pathOf(folder))).some(({ name }) => name === FILE_NAME);
      if (!isThere) return null;
      throw error;
    }
    try {
      return parseLevelFile(text).id;
    } catch {
      return null;
    }
  };

  /**
   * The folders with the level of that id. Only reads the ones that can have it, and throws when
   * one of those can't be read: a second level with the same id would come of taking it for gone.
   */
  const findFolders = async (id: string): Promise<string[]> => {
    const folders = (await listFolders()).filter(
      name => !name.startsWith(NEW_PREFIX) && (known.get(name) ?? id) === id,
    );
    const ids = await Promise.all(folders.map(readId));
    const isOld = (name: string) => name.startsWith(OLD_PREFIX);
    return folders
      .filter((_, index) => ids[index] === id)
      .sort((a, b) => Number(isOld(a)) - Number(isOld(b)));
  };

  const find = async (id: string): Promise<MyLevel | null> => {
    const [folder] = await findFolders(id);
    return folder === undefined ? null : await readFolder(folder);
  };

  const read = async (): Promise<MyLevels> => {
    const levels = new Map<string, MyLevel>();
    const problems: MyLevels['problems'] = [];
    const folders = await listFolders();
    const isOld = (name: string) => name.startsWith(OLD_PREFIX);
    const current = folders.filter(name => !name.startsWith(NEW_PREFIX) && !isOld(name));
    const results = await Promise.allSettled(current.map(readFolder));
    for (const [index, folder] of current.entries()) {
      try {
        const result = results[index];
        if (result.status === 'rejected') throw result.reason;
        const level = result.value;
        const other = levels.get(level.id);
        if (other) throw new Error(`"${other.folder}" has the same id`);
        levels.set(level.id, level);
      } catch (error) {
        console.error(`Failed to read "${folder}" of My levels:`, error);
        const reason = error instanceof Error ? error.message : `${error}`;
        const message = error instanceof UnreadableError ? 'it can’t be read' : reason;
        problems.push({ folder, message });
      }
    }
    // The editor can have closed after an old version was moved away and before the new one came.
    for (const folder of folders.filter(isOld).reverse()) {
      try {
        const id = await readId(folder);
        if (id !== null && !levels.has(id)) levels.set(id, await readFolder(folder));
        else if (isLeftover(folder)) await tidy(folder);
      } catch (error) {
        // It may be all there is of that level.
        console.error(`Failed to read "${folder}" of My levels:`, error);
      }
    }
    for (const folder of folders) {
      if (folder.startsWith(NEW_PREFIX) && isLeftover(folder)) await tidy(folder);
    }
    return { levels, problems };
  };

  const writeContents = async (
    folder: string,
    { levels, main, files }: Pick<LevelPackage, 'levels' | 'main' | 'files'>,
    pictures: ReadonlyMap<string, Uint8Array>,
  ) => {
    const write = (content: Uint8Array | string, ...names: string[]) =>
      fs.writeFile(
        pathOf(folder, ...names),
        typeof content === 'string' ? encode(content) : (content as Buffer),
      );
    const hashes: Record<string, string> = {};
    for (const [path, content] of files) {
      hashes[path] = await hashBytes(content);
      await write(content, FILES_DIR, path);
    }
    for (const level of levels) {
      const names = level === main ? [] : [LEVELS_DIR, toSafeName(level.id)];
      const picture = pictures.get(level.id);
      if (picture) await write(picture, ...names, PICTURE_NAME);
      if (level !== main) await write(saveLevel(level).content, ...names, FILE_NAME);
    }
    await write(JSON.stringify({ files: hashes }, null, 2), MANIFEST_NAME);
    await write(saveLevel(main).content, FILE_NAME);
  };

  /** Moves a finished folder to the first name for the level that is free. */
  const settle = async (from: string, name: string) => {
    const slug = toSlug(name);
    for (let count = 1; ; count++) {
      const folder = count === 1 ? slug : `${slug}-${count}`;
      if (await fs.existFile(pathOf(folder))) continue;
      try {
        await fs.move(pathOf(from), pathOf(folder));
        return folder;
      } catch (error) {
        // Another window can have taken the name just now.
        if (!(await fs.existFile(pathOf(folder)))) throw error;
      }
    }
  };

  return {
    read,

    /**
     * Writes a level with all it needs, whole or not at all. It takes the place of the one with the
     * same id, unless `isNew`: then that one stays, which another window wrote just now. Returns
     * the one that is there.
     */
    async write(
      content: Pick<LevelPackage, 'levels' | 'main' | 'files'>,
      pictures: ReadonlyMap<string, Uint8Array>,
      { isNew = false }: { isNew?: boolean } = {},
    ): Promise<MyLevel> {
      const { id, name } = content.main;
      const folder = getTemporaryName(NEW_PREFIX);
      try {
        await writeContents(folder, content, pictures);
        const [before] = await findFolders(id);
        if (before !== undefined && isNew) {
          await tidy(folder);
          return await readFolder(before);
        }
        if (before === undefined) {
          const own = await settle(folder, name);
          // Another window can have written the same one in the meantime. Both keep the first.
          const [first] = isNew ? await findFolders(id) : [own];
          if (first !== own) await tidy(own);
          return await readFolder(first);
        }
        const old = getTemporaryName(OLD_PREFIX);
        await fs.move(pathOf(before), pathOf(old));
        let own: string;
        try {
          own = await settle(folder, name);
        } catch (error) {
          await fs.move(pathOf(old), pathOf(before));
          throw error;
        }
        await tidy(old);
        return await readFolder(own);
      } catch (error) {
        await tidy(folder);
        throw error;
      }
    },

    /** The level as it is there now, or null. */
    find,

    async rename(id: string, name: string): Promise<MyLevel | null> {
      const level = await find(id);
      if (!level) return null;
      const { folder, file } = level;
      const { content } = copyLevel(openLevel('', file), { name });
      const next = pathOf(folder, `${NEW_PREFIX}${FILE_NAME}`);
      await fs.writeFile(next, content as Buffer);
      await fs.move(next, pathOf(folder, FILE_NAME));
      return await readFolder(folder);
    },

    /** Moves it to the trash of the system. */
    async remove(id: string): Promise<void> {
      // An old version that is still there would take its place.
      for (const folder of (await findFolders(id)).reverse()) {
        await fs.trash(pathOf(folder));
        known.delete(folder);
      }
    },

    /** The level and the ones that came along, each after the ones it has copies of. */
    openLevels: ({ file, inner }: MyLevel): { main: Level; levels: Map<string, Level> } => {
      const main = openLevel('', file);
      const others = inner.map(item => openLevel('', item));
      return { main, levels: new Map([...others, main].map(level => [level.id, level])) };
    },

    async readFile({ folder, hashes }: MyLevel, path: string): Promise<Uint8Array | null> {
      if (!hashes.has(path)) return null;
      return await fs.readFile(pathOf(folder, FILES_DIR, path)).catch(error => {
        throw new UnreadableError(folder, error);
      });
    },

    /** The picture of the level, or of one that came along with it. */
    async readPicture({ folder, id }: MyLevel, of = id): Promise<Uint8Array | null> {
      const names = of === id ? [] : [LEVELS_DIR, toSafeName(of)];
      const path = pathOf(folder, ...names, PICTURE_NAME);
      return (await fs.existFile(path)) ? await fs.readFile(path) : null;
    },
  };
}
