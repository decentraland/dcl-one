import { ActionType, ComponentName } from '@dcl/asset-packs';

import { t } from '../../../i18n';
import { getRelativeResourcePath, getResourcesBasePath } from '../../../utils/path-utils';
import type { CompositeJson } from '../format';
import { getRevision } from '../format';
import type { Level } from '../level';
import { toFile } from '../level';
import { LEVEL_INSTANCE } from '../links';
import type { Levels } from '../sync';
import { findLoops } from '../sync';
import { keepScriptValues, mapComposite, mapCompositeFiles } from './component-files';
import type { FoundFiles, ReadFile, ToPath } from './find-files';
import { findFiles, LevelFilesError } from './find-files';
import { relocateLevels, sortLevels } from './relocate';

/** Stands for the folder of a level's files, which is another one in every scene. */
export const ASSET_PATH = '{assetPath}/';

/** A level with all it needs, for a place where nothing else of its scene is. */
export type LevelPackage = {
  /** Each after the ones it has copies of, with `ASSET_PATH` in the paths of files. */
  levels: Level[];
  /** The one that the others came along with. */
  main: Level;
  /** By their path in the folder of the files. */
  files: Map<string, Uint8Array>;
  /** The folder of the scene that `files` are in. */
  base: string;
  found: FoundFiles;
};

/** The levels that `composite` has an action load, by their id. */
function readLoadedLevels(composite: CompositeJson): Set<string> {
  const ids = new Set<string>();
  const actions = composite.components.find(({ name }) => name === ComponentName.ACTIONS);
  for (const entry of Object.values(actions?.data ?? {})) {
    const { value } = (entry as { json: { value: { type: string; jsonPayload: string }[] } }).json;
    for (const { type, jsonPayload } of value) {
      if (type !== ActionType.LOAD_LEVEL) continue;
      try {
        ids.add((JSON.parse(jsonPayload) as { level: string }).level);
      } catch {
        // The action does nothing in its scene either.
      }
    }
  }
  return ids;
}

/** The level, the ones it has copies of and the ones it loads, and those of these. */
export function gatherLevels(levels: Levels, id: string): Level[] {
  const ids = new Set([id]);
  for (const next of ids) {
    const level = levels.get(next);
    if (!level) continue;
    for (const used of [...level.uses, ...readLoadedLevels(toFile(level).composite)]) {
      if (levels.has(used)) ids.add(used);
    }
  }
  const loop = findLoops(levels);
  for (const next of ids) {
    if (loop.has(next)) {
      throw new LevelFilesError(
        t('{name} has a copy of itself inside', { name: levels.get(next)!.name }),
      );
    }
  }
  return sortLevels(levels, ids);
}

export async function packLevel(
  levels: Levels,
  id: string,
  read: ReadFile,
  toPath?: ToPath,
): Promise<LevelPackage> {
  const gathered = gatherLevels(levels, id);
  const found = await findFiles(
    gathered.map(level => toFile(level).composite),
    read,
    toPath,
  );
  const base = getResourcesBasePath([...found.files.keys()]);
  const toRelative = (path: string) => (base ? getRelativeResourcePath(path, base) : path);
  const packed = relocateLevels(
    gathered,
    text => {
      const path = found.paths.get(text);
      return path === undefined ? text : `${ASSET_PATH}${toRelative(path)}`;
    },
    () => '',
  );
  return {
    levels: packed,
    main: packed.find(level => level.id === id)!,
    files: new Map([...found.files].map(([path, { content }]) => [toRelative(path), content])),
    base,
    found,
  };
}

/**
 * The same for two levels with the same contents, wherever their files are. Their names are no part
 * of it. `hashes`: of each file in the folder of the files, by its path there.
 */
export function getFingerprint(
  levels: Iterable<Pick<Level, 'id'> & { composite: CompositeJson }>,
  hashes: ReadonlyMap<string, string>,
): string {
  const contents = [...levels].map(({ id, composite }) => {
    const withHashes = mapCompositeFiles(composite, text =>
      text.startsWith(ASSET_PATH) ? (hashes.get(text.slice(ASSET_PATH.length)) ?? text) : text,
    );
    const own = mapComposite(withHashes, (component, value) => {
      // The version of a level inside is told by its own contents, which are here too.
      if (component === LEVEL_INSTANCE) return { ...(value as object), revision: '' };
      return component === ComponentName.SCRIPT ? keepScriptValues(value) : value;
    });
    return `${id}:${getRevision(own)}`;
  });
  return [...contents.sort(), ...[...new Set(hashes.values())].sort()].join('\n');
}
