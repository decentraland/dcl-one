import type { FileSystemInterface } from '../../../data-layer/types';
import { hashBytes } from '../../../utils/hash';
import { toFile } from '../level';
import type { Levels } from '../sync';
import { createSceneReader, isInScene } from './incoming';
import { gatherLevels, getFingerprint, packLevel } from './package';
import type { MyLevel } from './store';

type Seen = {
  revisions: string;
  files: Map<string, { changedAt: number | undefined; hash: string }>;
  /** What it names and wasn't there. */
  missing: readonly string[];
  fingerprint: string;
};

/** Tells whether a level of the scene has the same contents as the one of My levels. */
export function createComparer(fs: FileSystemInterface) {
  const read = createSceneReader(fs);
  const seen = new Map<string, Seen>();
  const known = new WeakMap<MyLevel, string>();

  const readTime = async (path: string) => (await fs.stat(path).catch(() => null))?.changedAt;

  const isUnchanged = async ({ files, missing }: Seen) => {
    for (const path of missing) if (await isInScene(fs, path)) return false;
    for (const [path, file] of files) {
      const changedAt = await readTime(path);
      if (changedAt !== undefined && changedAt === file.changedAt) continue;
      const content = await read(path);
      if (!content || (await hashBytes(content)) !== file.hash) return false;
      file.changedAt = changedAt;
    }
    return true;
  };

  const getSceneFingerprint = async (levels: Levels, id: string): Promise<string> => {
    const revisions = gatherLevels(levels, id)
      .map(level => `${level.id}:${level.revision}`)
      .join();
    const before = seen.get(id);
    if (before?.revisions === revisions && (await isUnchanged(before))) return before.fingerprint;

    // Before the contents: a file that changes in between is read again next time.
    const times = new Map<string, number | undefined>();
    const {
      levels: packed,
      files,
      found,
    } = await packLevel(levels, id, async path => {
      times.set(path, await readTime(path));
      return await read(path);
    });
    const paths = [...found.files.keys()];
    const hashes = new Map<string, string>();
    const contents: Seen['files'] = new Map();
    for (const [index, [path, content]] of [...files].entries()) {
      const hash = await hashBytes(content);
      hashes.set(path, hash);
      contents.set(paths[index], { changedAt: times.get(paths[index]), hash });
    }
    const fingerprint = getFingerprint(
      packed.map(level => ({ id: level.id, composite: toFile(level).composite })),
      hashes,
    );
    seen.set(id, { revisions, files: contents, missing: [...found.missing.keys()], fingerprint });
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
