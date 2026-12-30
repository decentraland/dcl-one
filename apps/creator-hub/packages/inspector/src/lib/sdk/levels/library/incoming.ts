import type { FileSystemInterface } from '../../../data-layer/types';
import { hashBytes } from '../../../utils/hash';
import { getRelativeResourcePath } from '../../../utils/path-utils';
import { FILE_NAME, getNewLevelPath } from '../format';
import type { Level } from '../level';
import { copyLevel, toFile } from '../level';
import type { Levels } from '../sync';
import { readTexts } from './component-files';
import type { FoundFiles, ReadFile } from './find-files';
import { findFiles, LevelFilesError } from './find-files';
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

type Target = { path: string; isThere: boolean };

export const createSceneReader =
  (fs: FileSystemInterface): ReadFile =>
  async path => {
    if (path.startsWith('..') || !(await fs.existFile(path))) return null;
    try {
      return await fs.readFile(path);
    } catch {
      // A folder, or a file that this user may not read.
      return null;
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
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Where the scripts of the scene's version go, by the path they have there. */
function matchScripts(
  before: readonly Level[],
  base: string | null,
  targets: ReadonlyMap<string, Target>,
): Map<string, string> {
  const scripts = [...targets].filter(([file]) => isScript(file));
  const moved = new Map<string, string>();
  for (const [text, kind] of readTexts(before.map(level => toFile(level).composite))) {
    if (kind !== 'file' || !isScript(text)) continue;
    const file = base === null ? null : base ? getRelativeResourcePath(text, base) : text;
    const alike = scripts.filter(([other]) => nameOf(other) === nameOf(text));
    const target = targets.get(file ?? '') ?? (alike.length === 1 ? alike[0][1] : undefined);
    if (target && target.path !== text) moved.set(text, target.path);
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
      const nextPart = Math.max(level.nextPart, own.nextPart);
      return { ...renamed, nextPart, revision: level.revision };
    }),
    text => targets.get(found.paths.get(text) ?? '')?.path ?? text,
    ({ id }) => paths.get(id)!,
  );
  return {
    levels: relocated.filter(({ id }) => isReplacing || !levels.has(id)),
    versions: relocated,
    move: moveScripts(
      levels,
      new Set(before.map(({ id }) => id)),
      matchScripts(before, base, targets),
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
