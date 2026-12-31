import { hashBytes } from '../../../utils/hash';
import type { CompositeJson } from '../format';
import { readTexts } from './component-files';
import type { FoundFiles } from './find-files';
import { resolve } from './find-files';
import { ASSET_PATH } from './package';

/** A version of a level that another one takes the place of. */
export type Before = {
  /** The hash of each file, by its path in the folder of the files. */
  hashes: ReadonlyMap<string, string>;
  /** Null when what the level itself names can't be told any more. */
  composites: readonly CompositeJson[] | null;
};

/** The folder of the files can have been any folder that they were all in. */
const isAt = (path: string, inFolder: string) => path === inFolder || path.endsWith(`/${inFolder}`);

/**
 * The files that are missing now, and that the version from before has for the same purpose. One
 * that only has the same name, such as the `texture.png` of another model, doesn't count.
 */
export async function findLost(
  { hashes, composites }: Before,
  { files, missing }: FoundFiles,
): Promise<{ path: string; before: string[] }[]> {
  const named =
    composites &&
    new Set(
      [...readTexts(composites).keys()]
        .filter(text => text.startsWith(ASSET_PATH))
        .map(text => text.slice(ASSET_PATH.length)),
    );
  /** The same file in the version from before, also after it was changed, or moved in the scene. */
  const findBefore = async (path: string) => {
    const hash = await hashBytes(files.get(path)!.content);
    return [...hashes.keys()].filter(file => isAt(path, file) || hashes.get(file) === hash);
  };
  const lost = await Promise.all(
    [...missing].map(async ([path, mentions]) => {
      const before = new Set<string>();
      for (const { by, name } of mentions) {
        const candidates =
          by === null
            ? [...hashes.keys()].filter(file => isAt(name, file) && (!named || named.has(file)))
            : (await findBefore(by)).map(file => resolve(file, name));
        for (const file of candidates) if (hashes.has(file)) before.add(file);
      }
      return { path, before: [...before] };
    }),
  );
  return lost.filter(({ before }) => before.length > 0);
}
