import type { FileSystemInterface } from '../../data-layer/types';
import { toFileName } from './format';
import type { Level } from './level';
import { readLevel, saveLevel } from './level';
import type { OpenDocument } from './open-document';

/**
 * In the editor's own folder: not part of the scene, and no reason to build it again. The host
 * lets the editor write these files and no others there.
 */
export const EDITOR_DIR = '.editor/levels';
const WRITE_DELAY_MS = 500;

/** `base`: the version that the edits were made on. */
type Draft = { base: string; level: Level };

/** Keeps the edits of open levels that aren't saved, for when the editor closes on them. */
export function createDrafts(fs: FileSystemInterface) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const getPath = (id: string) => `${EDITOR_DIR}/${toFileName(id)}.json`;

  let last: Promise<unknown> = Promise.resolve();
  /** One after the other, so that no write ends after the draft was removed. */
  const inTurn = (run: () => Promise<void>) => {
    const turn = last.then(run);
    last = turn.catch(() => undefined);
    return turn;
  };

  const removeFile = async (id: string) => {
    const path = getPath(id);
    if (await fs.existFile(path)) await fs.rm(path);
  };

  const remove = (id: string) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
    return inTurn(() => removeFile(id));
  };

  const write = async (id: string, document: OpenDocument) => {
    if (!document.isDirty()) return removeFile(id);
    const { content } = saveLevel(await document.build());
    const file = { base: document.getSaved(), level: new TextDecoder().decode(content) };
    await fs.writeFile(getPath(id), Buffer.from(JSON.stringify(file)));
  };

  return {
    remove,
    /** Which levels have edits that were not saved. */
    async list(levels: Iterable<Pick<Level, 'id'>>): Promise<string[]> {
      if (!(await fs.existFile(EDITOR_DIR))) return [];
      const names = new Set((await fs.readdir(EDITOR_DIR)).map(({ name }) => name));
      return [...levels]
        .map(({ id }) => id)
        .filter(id => names.has(getPath(id).slice(EDITOR_DIR.length + 1)));
    },
    /** Writes it soon, once for many edits in a row, but never later for those that follow. */
    schedule(id: string, document: OpenDocument) {
      if (timers.has(id)) return;
      const run = () => {
        timers.delete(id);
        inTurn(() => write(id, document)).catch(error =>
          console.error('Failed to keep the edits of a level that are not saved:', error),
        );
      };
      timers.set(id, setTimeout(run, WRITE_DELAY_MS));
    },
    /** Null when there is none. Throws when it can't be read. */
    async read({ id, path }: Pick<Level, 'id' | 'path'>): Promise<Draft | null> {
      const file = getPath(id);
      if (!(await fs.existFile(file))) return null;
      // The host hands over plain bytes, whose `toString` is not their text.
      const { base, level } = JSON.parse(new TextDecoder().decode(await fs.readFile(file)));
      return { base, level: readLevel(path, new TextEncoder().encode(level)) };
    },
  };
}
