import type { FileSystemInterface } from '../../../data-layer/types';
import { hashBytes } from '../../../utils/hash';
import { FILE_NAME, getNewLevelPath } from '../format';
import type { Level } from '../level';
import { copyLevel, toFile } from '../level';
import type { Levels } from '../sync';
import { readTexts } from './component-files';
import type { FoundFiles, ReadFile } from './find-files';
import { findFiles, LevelFilesError, nameOf } from './find-files';
import { ASSET_PATH, gatherLevels, packLevel } from './package';
import type { ScriptMove } from './relocate';
import { moveScripts, relocateLevels } from './relocate';

/** What a scene has, at the time that something comes in. */
export type SceneLevels = {
  levels: Levels;
  /** The paths of all files of levels, also of the ones that can't be read. */
  taken: readonly string[];
};

/** Levels that come into a scene, with their files where they will be there. */
export type Incoming = {
  /** To add, or to take the place of the ones with the same ids. */
  levels: Level[];
  /** What the copies inside `levels` were made from. */
  versions: Level[];
  move: ScriptMove;
  /** What the levels name and didn't bring, as they are of use without it. */
  missing: string[];
  /** The files that these levels need and that the scene doesn't have yet, by their path. */
  pickFiles(levels: Iterable<Level>): Map<string, Uint8Array>;
};

/** A level from outside the scene. Its paths start with `ASSET_PATH`. */
export type Source = {
  id: string;
  levels: Levels;
  hashes: ReadonlyMap<string, string>;
  readFile: ReadFile;
};

/** Whether the scene has it. The host refuses to look for one outside of its folder. */
export const isInScene = async (fs: FileSystemInterface, path: string): Promise<boolean> =>
  !path.startsWith('..') && (await fs.existFile(path));

type Target = { path: string; isThere: boolean };

async function isFolder(fs: FileSystemInterface, path: string): Promise<boolean> {
  const name = nameOf(path);
  const siblings = await fs.readdir(path.slice(0, -name.length)).catch(() => []);
  // An import can have other capitals than the folder, where the system doesn't mind.
  return siblings.some(item => item.isDirectory && item.name.toLowerCase() === name.toLowerCase());
}

export const createSceneReader =
  (fs: FileSystemInterface): ReadFile =>
  async path => {
    if (!(await isInScene(fs, path))) return null;
    try {
      return await fs.readFile(path);
    } catch (cause) {
      if (await isFolder(fs, path)) return null;
      throw new LevelFilesError(`${path} can’t be read. Try again`, { cause });
    }
  };

/** Every scene has this one, and it is there before the packages are installed. */
const SDK_PACKAGE = '@dcl/sdk';

/** Throws when the scripts need a package that the scene doesn't have: it could not be built. */
async function checkPackages(packages: ReadonlySet<string>, read: ReadFile) {
  const getListed = async (): Promise<object> => {
    const content = await read('package.json');
    const { dependencies, devDependencies } = JSON.parse(
      content ? new TextDecoder().decode(content) : '{}',
    );
    return { ...dependencies, ...devDependencies };
  };
  for (const name of packages) {
    if (name === SDK_PACKAGE || (await read(`node_modules/${name}/package.json`))) continue;
    if (!Object.hasOwn(await getListed(), name)) {
      throw new LevelFilesError(`Its code needs the package "${name}", which this scene lacks`);
    }
  }
}

/** The files in groups: the ones that name each other have to stay where they are from there. */
function groupFiles(files: FoundFiles['files']): string[][] {
  const groups = new Map<string, Set<string>>();
  for (const [path, { needs }] of files) {
    const joined = new Set([path, ...needs]);
    for (const member of [...joined]) {
      for (const other of groups.get(member) ?? []) joined.add(other);
    }
    for (const member of joined) groups.set(member, joined);
  }
  return [...new Set(groups.values())].map(group => [...group]);
}

/** Finds a place for each file. One of the scene with other contents is never written over. */
async function placeFiles(
  { hashes }: Source,
  files: FoundFiles['files'],
  read: ReadFile,
  /** Where the version that the scene has keeps its files, or null. */
  base: string | null,
  folder: string,
): Promise<Map<string, Target>> {
  const targets = new Map<string, Target>();
  const compare = async (path: string, file: string) => {
    const content = await read(path);
    if (!content) return 'free';
    return (await hashBytes(content)) === hashes.get(file) ? 'same' : 'taken';
  };
  const tryBase = async (group: readonly string[], prefix: string, isOwn: boolean) => {
    const found = new Map<string, Target>();
    for (const file of group) {
      const path = `${prefix}${file}`;
      const state = await compare(path, file);
      if (state === 'taken' || (state === 'free' && !isOwn)) return null;
      found.set(file, { path, isThere: state === 'same' });
    }
    return found;
  };
  for (const group of groupFiles(files)) {
    let found = base === null ? null : await tryBase(group, base && `${base}/`, false);
    for (let count = 1; !found; count++) {
      found = await tryBase(group, `${folder}/files${count === 1 ? '' : `-${count}`}/`, true);
    }
    for (const [file, target] of found) targets.set(file, target);
  }
  return targets;
}

const isScript = (path: string) => /\.[cm]?[jt]sx?$/i.test(path);

const readScripts = (levels: readonly Level[]) =>
  [...readTexts(levels.map(level => toFile(level).composite))].flatMap(([text, kind]) =>
    kind === 'file' && isScript(text) ? [text] : [],
  );

/** How many names two paths have in common, from the end. */
function countShared(a: string, b: string): number {
  const [one, other] = [a.split('/').reverse(), b.split('/').reverse()];
  const count = one.findIndex((name, index) => name !== other[index]);
  return count === -1 ? one.length : count;
}

/** The script of `to` that each one of `from` is another version of, where that is clear. */
function matchScripts(from: readonly Level[], to: readonly Level[]): Map<string, string> {
  const scripts = readScripts(to);
  const moved = new Map<string, string>();
  for (const text of readScripts(from)) {
    const shared = scripts.map(other => countShared(text, other));
    const most = Math.max(0, ...shared);
    const alike = scripts.filter((_, index) => shared[index] === most);
    if (most > 0 && alike.length === 1 && alike[0] !== text) moved.set(text, alike[0]);
  }
  return moved;
}

/**
 * Makes a level from outside ready for the scene. The ones that came along with it are only added
 * when the scene lacks them, or all brought in with `isReplacing`.
 */
export async function prepareIncoming(
  source: Source,
  { levels, taken }: SceneLevels,
  fs: FileSystemInterface,
  { isReplacing = false }: { isReplacing?: boolean } = {},
): Promise<Incoming> {
  const read = createSceneReader(fs);
  const gathered = gatherLevels(source.levels, source.id);
  const found = await findFiles(
    gathered.map(level => toFile(level).composite),
    source.readFile,
    text => (text.startsWith(ASSET_PATH) ? text.slice(ASSET_PATH.length) : null),
  );
  await checkPackages(found.packages, read);

  const paths = new Map<string, string>();
  for (const { id, name } of gathered) {
    paths.set(id, levels.get(id)?.path ?? getNewLevelPath(name, [...taken, ...paths.values()]));
  }
  const before = isReplacing ? gathered.flatMap(({ id }) => levels.get(id) ?? []) : [];
  const base = before.length
    ? await packLevel(levels, source.id, read).then(
        packed => packed.base,
        // One of its files is gone, which the version that comes in has.
        () => null,
      )
    : null;
  const folder = paths.get(source.id)!.slice(0, -FILE_NAME.length - 1);
  const targets = await placeFiles(source, found.files, read, base, folder);

  const relocated = relocateLevels(
    gathered.map(level => {
      const own = levels.get(level.id);
      if (!own) return level;
      const { level: renamed } = copyLevel(level, { name: own.name });
      return { ...renamed, revision: level.revision };
    }),
    text => targets.get(found.paths.get(text) ?? '')?.path ?? text,
    ({ id }) => paths.get(id)!,
  );
  const shared = relocated.filter(({ id }) => levels.has(id));
  const own = shared.map(({ id }) => levels.get(id)!);
  const ids = new Set(own.map(({ id }) => id));
  // What a copy changed of a script is told by the path of the script. Where the scene keeps its
  // own version of a level, the copies that come in have to say the path that this one has.
  const versions = isReplacing
    ? relocated
    : [
        ...moveScripts(
          new Map(relocated.map(level => [level.id, level])),
          ids,
          matchScripts(shared, own),
        ).levels.values(),
      ];
  return {
    levels: versions.filter(({ id }) => isReplacing || !levels.has(id)),
    versions,
    missing: [...found.missing.keys()],
    move: moveScripts(
      levels,
      isReplacing ? ids : new Set(),
      isReplacing ? matchScripts(own, shared) : new Map(),
    ),
    pickFiles(written) {
      const files = new Map([...targets].map(([file, { path }]) => [path, file]));
      const texts = readTexts([...written].map(level => toFile(level).composite));
      const needed = new Set([...texts.keys()].flatMap(text => files.get(text) ?? []));
      for (const file of needed)
        for (const other of found.files.get(file)!.needs) needed.add(other);
      return new Map(
        [...needed].flatMap(file => {
          const { path, isThere } = targets.get(file)!;
          return isThere ? [] : [[path, found.files.get(file)!.content]];
        }),
      );
    },
  };
}
