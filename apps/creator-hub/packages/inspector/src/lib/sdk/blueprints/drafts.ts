import type { FileSystemInterface } from '../../data-layer/types';
import type { Blueprint } from './blueprint';
import { readBlueprint, saveBlueprint } from './blueprint';
import type { OpenDocument } from './open-document';

/**
 * In the editor's own folder: not part of the scene, and no reason to build it again. The host
 * lets the editor write these files and no others there.
 */
export const EDITOR_DIR = '.editor/blueprints';
const WRITE_DELAY_MS = 500;

/** `base`: the version that the edits were made on. */
type Draft = { base: string; blueprint: Blueprint };

/** Keeps the edits of open blueprints that aren't saved, for when the editor closes on them. */
export function createDrafts(fs: FileSystemInterface) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const getPath = (id: string) => `${EDITOR_DIR}/${id.replace(/[^\w-]/g, '_')}.json`;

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
    const { content } = saveBlueprint(await document.build());
    const file = { base: document.getSaved(), blueprint: new TextDecoder().decode(content) };
    await fs.writeFile(getPath(id), Buffer.from(JSON.stringify(file)));
  };

  return {
    remove,
    /** Which blueprints have edits that were not saved. */
    async list(blueprints: Iterable<Pick<Blueprint, 'id'>>): Promise<string[]> {
      if (!(await fs.existFile(EDITOR_DIR))) return [];
      const names = new Set((await fs.readdir(EDITOR_DIR)).map(({ name }) => name));
      return [...blueprints]
        .map(({ id }) => id)
        .filter(id => names.has(getPath(id).slice(EDITOR_DIR.length + 1)));
    },
    /** Writes it soon, once for many edits in a row, but never later for those that follow. */
    schedule(id: string, document: OpenDocument) {
      if (timers.has(id)) return;
      const run = () => {
        timers.delete(id);
        inTurn(() => write(id, document)).catch(error =>
          console.error('Failed to keep the edits of a blueprint that are not saved:', error),
        );
      };
      timers.set(id, setTimeout(run, WRITE_DELAY_MS));
    },
    /** Null when there is none. Throws when it can't be read. */
    async read({ id, path }: Pick<Blueprint, 'id' | 'path'>): Promise<Draft | null> {
      const file = getPath(id);
      if (!(await fs.existFile(file))) return null;
      // The host hands over plain bytes, whose `toString` is not their text.
      const { base, blueprint } = JSON.parse(new TextDecoder().decode(await fs.readFile(file)));
      return { base, blueprint: readBlueprint(path, new TextEncoder().encode(blueprint)) };
    },
  };
}
