import { Transform } from '@dcl/ecs';

import { t } from '../../../i18n';
import type { FileSystemInterface } from '../../../data-layer/types';
import { hashBytes } from '../../../utils/hash';
import { isSafeResourcePath } from '../../../utils/path-utils';
import type { LevelInstanceComponent } from '../../components';
import type { LevelFile } from '../format';
import {
  FILE_NAME,
  hash,
  LevelFormatError,
  NewerFormatError,
  parseLevelFile,
  toFileName,
  toSlug,
} from '../format';
import type { Level } from '../level';
import { copyLevel, openLevel, saveLevel } from '../level';
import { LEVEL_INSTANCE } from '../links';
import { LevelFilesError, nameOf } from './find-files';
import type { Before } from './find-lost';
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

/** Why a level can't be used, which is never a reason to hold up another one. */
type Problem =
  /** Something keeps it from being read, which can be over in a moment. */
  | 'locked'
  /** What is in its folder is no level any more, now or later. */
  | 'damaged'
  | 'newer'
  /** Another folder has the same level. */
  | 'copy';

const REASONS: Record<Problem, string> = {
  locked: t('It can’t be read right now. Try again'),
  damaged: t('Its files are damaged. Save it again from a scene that has it, or delete it'),
  newer: t('It was made with a newer Creator Hub'),
  copy: t('It is in My levels twice. Delete the one you don’t need'),
};

const REFUSALS: Record<Problem, (name: string) => string> = {
  locked: name =>
    t('“{name}” in My levels can’t be read right now. Try again, or delete it there', { name }),
  damaged: name =>
    t(
      '“{name}” in My levels is damaged. Save it again from a scene that has it, or delete it there',
      { name },
    ),
  newer: name => t('“{name}” in My levels was made with a newer Creator Hub', { name }),
  copy: name => t('“{name}” in My levels is there twice. Delete the one you don’t need', { name }),
};

/** The system refuses to read something that is there. */
class LockedError extends Error {}

/** What was asked for needs a level that can't be used. */
class BrokenLevelError extends Error {
  constructor(name: string, problem: Problem, options?: ErrorOptions) {
    super(REFUSALS[problem](name), options);
  }
}

/** A folder whose level can't be used. It has a card, or nobody could get rid of it. */
export type BrokenLevel = {
  /** What tells it from the others. No level has such an id. */
  key: string;
  folder: string;
  name: string;
  reason: string;
};

export type MyLevels = {
  levels: ReadonlyMap<string, MyLevel>;
  broken: BrokenLevel[];
};

/** What is in a folder. */
type Found = {
  folder: string;
  /** What tells its level from others, or null when nothing does. */
  mark: string | null;
  name: string | null;
  level: MyLevel | null;
  problem: Problem | null;
  cause?: unknown;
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

/**
 * A folder has this at the end of its name, so that its level is known while nothing in it can be
 * read. A folder that got its name by hand has none, and is known by what is in it.
 */
const getMark = (id: string) => hash(id);
const readMark = (folder: string) => /-([\da-f]{14})$/.exec(folder)?.[1] ?? null;

const getTemporaryName = (prefix: string, folder = 'level') =>
  `${prefix}${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${getOwnName(folder)}`;

/** The name of the folder before it was moved away. */
const getOwnName = (folder: string) => folder.replace(/^~old-\d+-[^-]+-?/, '');
const isOld = (folder: string) => folder.startsWith(OLD_PREFIX);

/** A name for a level of which only the folder is known. */
const guessName = (folder: string) =>
  getOwnName(folder)
    .replace(/-[\da-f]{14}$/, '')
    .replace(/-/g, ' ')
    .trim() || 'level';

const isLeftover = (name: string) => {
  const time = Number(/^~(?:new|old)-(\d+)-/.exec(name)?.[1]);
  return time > 0 && Date.now() - time > LEFTOVER_AGE_MS;
};

function parseManifest(text: string): Map<string, string> {
  const { files } = JSON.parse(text) as { files: Record<string, string> };
  const hashes = new Map(Object.entries(files));
  for (const path of hashes.keys()) {
    // untranslated: a mistake of the editor, never of the user
    if (!isSafeResourcePath(path)) throw new Error(`"${path}" is not in its folder`);
  }
  return hashes;
}

const getComposites = ({ file, inner }: MyLevel) => [file, ...inner].map(level => level.composite);

/** What is in a folder, which is nothing when it isn't there. Throws when that can't be told. */
export async function listFolder(fs: FileSystemInterface, path: string) {
  try {
    return await fs.readdir(path);
  } catch (error) {
    if (!(await fs.existFile(path))) return [];
    throw error;
  }
}

export type LevelStore = ReturnType<typeof createStore>;

/** The levels of the user on disk. Another window can change them at any time. */
export function createStore(fs: LibraryFs) {
  /** The level of each folder, as it was last read. */
  const known = new Map<string, { mark: string; name: string }>();
  const pathOf = (...names: string[]) => [LIBRARY_DIR, ...names].join('/');

  const list = async (path: string) => {
    try {
      return await listFolder(fs, path);
    } catch (cause) {
      throw new LockedError(t('My levels can’t be read right now. Try again'), { cause });
    }
  };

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

  /** Null for a file that isn't there. Throws a `LockedError` when it can't be read. */
  const readFile = async (path: string): Promise<Uint8Array | null> => {
    try {
      return await fs.readFile(path);
    } catch (cause) {
      const name = nameOf(path);
      const siblings = await list(path.slice(0, -name.length - 1));
      if (!siblings.some(item => item.name === name)) return null;
      // untranslated: only logged, the card says why
      throw new LockedError(`${path} can’t be read`, { cause });
    }
  };

  /** The hash of each file as it is on disk. */
  const hashFiles = async (path: string, prefix = ''): Promise<[string, string][]> => {
    const files: [string, string][] = [];
    for (const { name, isDirectory } of await list(path)) {
      if (name.startsWith('.')) continue;
      const next = `${path}/${name}`;
      if (isDirectory) files.push(...(await hashFiles(next, `${prefix}${name}/`)));
      else {
        const content = await readFile(next);
        if (content) files.push([`${prefix}${name}`, await hashBytes(content)]);
      }
    }
    return files;
  };

  /** From the list of them, or from the files themselves when that is gone or damaged. */
  const readHashes = async (folder: string): Promise<Map<string, string>> => {
    const manifest = await readFile(pathOf(folder, MANIFEST_NAME));
    try {
      if (manifest) return parseManifest(decode(manifest));
    } catch (error) {
      console.warn(`The list of files of "${folder}" is not valid:`, error);
    }
    return new Map(await hashFiles(pathOf(folder, FILES_DIR)));
  };

  const readLevelFile = async (...names: string[]): Promise<LevelFile> => {
    const bytes = await readFile(pathOf(...names, FILE_NAME));
    // untranslated: only logged; the card says that the files are damaged
    if (!bytes) throw new LevelFormatError('The file is missing');
    return parseLevelFile(decode(bytes));
  };

  /** Null for a folder that is gone: another window can have moved it just now. */
  const inspect = async (folder: string): Promise<Found | null> => {
    try {
      const file = await readLevelFile(folder);
      const mark = getMark(file.id);
      known.set(folder, { mark, name: file.name });
      const inner = await Promise.all(
        (await list(pathOf(folder, LEVELS_DIR)))
          .filter(({ isDirectory, name }) => isDirectory && !name.startsWith('.'))
          .map(({ name }) => readLevelFile(folder, LEVELS_DIR, name)),
      );
      const { id, name } = file;
      const hashes = await readHashes(folder);
      const level = { id, name, folder, parts: countParts(file), file, inner, hashes };
      return { folder, mark, name, level, problem: null };
    } catch (cause) {
      if (!(await fs.existFile(pathOf(folder)))) return null;
      const before = known.get(folder);
      const problem =
        cause instanceof LockedError
          ? 'locked'
          : cause instanceof NewerFormatError
            ? 'newer'
            : 'damaged';
      return {
        folder,
        mark: before?.mark ?? readMark(folder),
        name: before?.name ?? null,
        level: null,
        problem,
        cause,
      };
    }
  };

  /** The best one of a level first. An old version only counts when there is no other. */
  const inspectAll = async (folders: readonly string[]): Promise<Found[]> => {
    const found = (await Promise.all(folders.map(inspect))).filter(item => item !== null);
    const rank = ({ folder, problem }: Found) =>
      Number(isOld(folder)) * 4 + Number(!!problem) * 2 + Number(!readMark(folder));
    return found.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        // The newest of the old ones has the highest time.
        (isOld(a.folder) ? -1 : 1) * (a.folder < b.folder ? -1 : 1),
    );
  };

  const listFolders = async () =>
    (await list(LIBRARY_DIR))
      .filter(({ isDirectory, name }) => isDirectory && !name.startsWith('.'))
      .map(({ name }) => name);

  /** The folders with the level of that id. Only opens the ones that can have it. */
  const findAll = async (id: string): Promise<Found[]> => {
    const mark = getMark(id);
    const folders = (await listFolders()).filter(
      name =>
        !name.startsWith(NEW_PREFIX) && (known.get(name)?.mark ?? readMark(name) ?? mark) === mark,
    );
    return (await inspectAll(folders)).filter(found => found.mark === mark);
  };

  const getLevel = ({ folder, name, level, problem, cause }: Found): MyLevel => {
    if (level) return level;
    throw new BrokenLevelError(name ?? guessName(folder), problem!, { cause });
  };

  const checkThere = (found: Found | null | undefined, { name }: Level): MyLevel => {
    if (!found) throw new Error(t('“{name}” is no longer in My levels', { name }));
    return getLevel(found);
  };

  const find = async (id: string): Promise<MyLevel | null> => {
    const [found] = await findAll(id);
    return found ? getLevel(found) : null;
  };

  const read = async (): Promise<MyLevels> => {
    const levels = new Map<string, MyLevel>();
    const broken: BrokenLevel[] = [];
    const folders = await listFolders();
    const owners = new Map<string, Found>();
    for (const found of await inspectAll(folders.filter(name => !name.startsWith(NEW_PREFIX)))) {
      const { folder, mark, name, level, cause } = found;
      const owner = mark === null ? undefined : owners.get(mark);
      if (owner && isOld(folder)) {
        // The editor can have closed before it was deleted. It may be needed while the other one
        // can't be used.
        if (owner.level && isLeftover(folder)) await tidy(folder);
        continue;
      }
      if (mark !== null && !owner) owners.set(mark, found);
      if (level && !owner) {
        levels.set(level.id, level);
        continue;
      }
      const problem = owner ? 'copy' : found.problem!;
      console.error(`"${folder}" of My levels can't be used (${problem}):`, cause);
      broken.push({
        key: `~${folder}`,
        folder,
        name: name ?? guessName(folder),
        reason: REASONS[problem],
      });
    }
    for (const folder of folders) {
      if (folder.startsWith(NEW_PREFIX) && isLeftover(folder)) await tidy(folder);
    }
    return { levels, broken };
  };

  const trash = async (folder: string) => {
    if (await fs.existFile(pathOf(folder))) await fs.trash(pathOf(folder));
    known.delete(folder);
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
      const names = level === main ? [] : [LEVELS_DIR, toFileName(level.id)];
      const picture = pictures.get(level.id);
      if (picture) await write(picture, ...names, PICTURE_NAME);
      if (level !== main) await write(saveLevel(level).content, ...names, FILE_NAME);
    }
    await write(JSON.stringify({ files: hashes }, null, 2), MANIFEST_NAME);
    await write(saveLevel(main).content, FILE_NAME);
  };

  /** Moves a finished folder to the first name for the level that is free. */
  const settle = async (from: string, { id, name }: Level) => {
    const slug = toSlug(name);
    for (let count = 1; ; count++) {
      const folder = `${count === 1 ? slug : `${slug}-${count}`}-${getMark(id)}`;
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
      const { main } = content;
      const { id } = main;
      const folder = getTemporaryName(NEW_PREFIX);
      try {
        await writeContents(folder, content, pictures);
        const [before] = await findAll(id);
        if (before && isNew) {
          await tidy(folder);
          return getLevel(before);
        }
        if (!before) {
          const own = await settle(folder, main);
          // Another window can have written the same one in the meantime. Both keep the first.
          const first = isNew ? (await findAll(id))[0] : await inspect(own);
          if (first && first.folder !== own) await tidy(own);
          return checkThere(first, main);
        }
        const old = getTemporaryName(OLD_PREFIX, before.folder);
        try {
          await fs.move(pathOf(before.folder), pathOf(old));
        } catch (cause) {
          throw new BrokenLevelError(before.name ?? guessName(before.folder), 'locked', { cause });
        }
        let own: string;
        try {
          own = await settle(folder, main);
        } catch (error) {
          await fs.move(pathOf(old), pathOf(before.folder));
          throw error;
        }
        await tidy(old);
        return checkThere(await inspect(own), main);
      } catch (error) {
        await tidy(folder);
        throw error;
      }
    },

    /** The level as it is there now, or null. Throws when it can't be used. */
    find,

    /** Whether it is there, also when it can't be used. */
    has: async (id: string) => (await findAll(id)).length > 0,

    /**
     * What a new version of the level would take the place of, or null. One that is damaged says
     * what is left of it. Throws when it can't be told what would be lost.
     */
    async findBefore(
      id: string,
    ): Promise<(Before & { folder: string; name: string | null }) | null> {
      const [found] = await findAll(id);
      if (!found) return null;
      const { folder, name, level, problem } = found;
      if (level) {
        return { folder, name, hashes: level.hashes, composites: getComposites(level) };
      }
      if (problem !== 'damaged') getLevel(found);
      const hashes = await readHashes(folder).catch(
        cause => getLevel({ ...found, problem: 'locked', cause }).hashes,
      );
      return { folder, name, hashes, composites: null };
    },

    /** Whether the folder of a level that can't be used is the one of that id. */
    isOf: ({ folder }: BrokenLevel, id: string) =>
      (known.get(folder)?.mark ?? readMark(folder)) === getMark(id),

    /** Whether a file that is on the list of a level is really there. */
    hasFile: (folder: string, path: string) => fs.existFile(pathOf(folder, FILES_DIR, path)),

    async rename(id: string, name: string): Promise<MyLevel | null> {
      const level = await find(id);
      if (!level) return null;
      const { folder, file } = level;
      const { content } = copyLevel(openLevel('', file), { name });
      const next = pathOf(folder, `${NEW_PREFIX}${FILE_NAME}`);
      await fs.writeFile(next, content as Buffer);
      await fs.move(next, pathOf(folder, FILE_NAME));
      const renamed = await inspect(folder);
      return renamed && getLevel(renamed);
    },

    /** Moves it to the trash of the system. */
    async remove(id: string): Promise<void> {
      const [first, ...others] = await findAll(id);
      // An old version that is still there would take its place.
      for (const { folder } of others) if (isOld(folder)) await trash(folder);
      if (first) await trash(first.folder);
    },

    /** The same for a folder whose level can't be used. */
    removeFolder: trash,

    /** The level and the ones that came along, each after the ones it has copies of. */
    openLevels: ({ file, inner }: MyLevel): { main: Level; levels: Map<string, Level> } => {
      const main = openLevel('', file);
      const others = inner.map(item => openLevel('', item));
      return { main, levels: new Map([...others, main].map(level => [level.id, level])) };
    },

    async readFile({ folder, name, hashes }: MyLevel, path: string): Promise<Uint8Array | null> {
      if (!hashes.has(path)) return null;
      const content = await readFile(pathOf(folder, FILES_DIR, path)).catch(cause => {
        throw new BrokenLevelError(name, 'locked', { cause });
      });
      if (content) return content;
      throw new LevelFilesError(
        t('“{name}” in My levels has lost its {file}. Save it again from a scene that has it', {
          name,
          file: nameOf(path),
        }),
      );
    },

    /** The picture of the level, or of one that came along with it. */
    async readPicture(folder: string, inner?: string): Promise<Uint8Array | null> {
      const names = inner === undefined ? [] : [LEVELS_DIR, toFileName(inner)];
      const path = pathOf(folder, ...names, PICTURE_NAME);
      return (await fs.existFile(path)) ? await fs.readFile(path) : null;
    },
  };
}
