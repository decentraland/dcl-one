import type { FileSystemInterface } from '../../../data-layer/types';
import { hashBytes } from '../../../utils/hash';
import { toFile } from '../level';
import type { Levels } from '../sync';
import { createSceneReader } from './incoming';
import { gatherLevels, getFingerprint, packLevel } from './package';
import type { MyLevel } from './store';

/** A bigger file is only read again when its size is another one. */
const MAX_REREAD_SIZE = 1024 * 1024;

type Seen = {
  revisions: string;
  files: Map<string, { size: number; hash: string }>;
  fingerprint: string;
};

/** Tells whether a level of the scene has the same contents as the one of My levels. */
export function createComparer(fs: FileSystemInterface) {
  const read = createSceneReader(fs);
  const seen = new Map<string, Seen>();
  const known = new WeakMap<MyLevel, string>();

  const isUnchanged = async ({ files }: Seen) => {
    for (const [path, { size, hash }] of files) {
      const now = await fs.stat(path).catch(() => null);
      if (now?.size !== size) return false;
      if (size > MAX_REREAD_SIZE) continue;
      const content = await read(path);
      if (!content || (await hashBytes(content)) !== hash) return false;
    }
    return true;
  };

  const getSceneFingerprint = async (levels: Levels, id: string): Promise<string> => {
    const revisions = gatherLevels(levels, id)
      .map(level => `${level.id}:${level.revision}`)
      .join();
    const before = seen.get(id);
    if (before?.revisions === revisions && (await isUnchanged(before))) return before.fingerprint;

    const { levels: packed, files, found } = await packLevel(levels, id, read);
    const paths = [...found.files.keys()];
    const hashes = new Map<string, string>();
    const contents: Seen['files'] = new Map();
    for (const [index, [path, content]] of [...files].entries()) {
      const hash = await hashBytes(content);
      hashes.set(path, hash);
      contents.set(paths[index], { size: content.byteLength, hash });
    }
    const fingerprint = getFingerprint(
      packed.map(level => ({ id: level.id, composite: toFile(level).composite })),
      hashes,
    );
    seen.set(id, { revisions, files: contents, fingerprint });
    return fingerprint;
  };

  const getOwnFingerprint = (level: MyLevel): string => {
    const fingerprint =
      known.get(level) ?? getFingerprint([level.file, ...level.inner], level.hashes);
    known.set(level, fingerprint);
    return fingerprint;
  };

  return {
    async isSame(levels: Levels, level: MyLevel): Promise<boolean> {
      try {
        return (await getSceneFingerprint(levels, level.id)) === getOwnFingerprint(level);
      } catch {
        // One of its files is gone in the scene, which the one of My levels has.
        return false;
      }
    },
  };
}
