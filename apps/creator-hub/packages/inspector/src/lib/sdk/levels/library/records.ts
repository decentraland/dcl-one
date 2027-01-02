import { t } from '../../../i18n';
import type { LibraryFs } from './store';
import { LIBRARY_DIR, listFolder } from './store';

/** What happened to a level when it was saved. The card tells it in the language of the editor. */
export type Note = {
  /** It pointed at entities of the scene it was made in. */
  lostReferences?: boolean;
  /** Names of the files that weren't there. */
  missing?: string[];
};

/** What is known about the custom items of the user, and what was chosen for My levels. */
export type Records = {
  /**
   * The items that became a level once, by their id. One that was deleted since doesn't come back.
   * `isHidden`: it can't be used, and its card was put away.
   */
  items: Record<string, { folder: string; isHidden?: boolean }>;
  /** What the creator should know about a level, by its id. Earlier versions wrote the sentence. */
  notes: Record<string, Note | string>;
  /** Whether the creator read that the items are now here. */
  isNoticeRead: boolean;
  /** Whether the last level that was created was also saved to My levels. */
  savesNewLevels: boolean;
};

const NAME = 'converted.json';
const PATH = `${LIBRARY_DIR}/${NAME}`;
const NEW_PATH = `${LIBRARY_DIR}/~${NAME}`;

export const NO_RECORDS: Records = {
  items: {},
  notes: {},
  isNoticeRead: false,
  savesNewLevels: false,
};

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseRecords(text: string): Records {
  const records = { ...NO_RECORDS, ...(JSON.parse(text) as Partial<Records>) };
  const isValid =
    isObject(records.items) &&
    Object.values(records.items).every(item => typeof item?.folder === 'string') &&
    isObject(records.notes);
  // untranslated: only logged
  if (!isValid) throw new Error('It has something else in it');
  return records;
}

/**
 * Reads and changes the records, which another window can have changed too. Throws when they are
 * there and can't be read: items that were deleted would come back, and the rest would be lost.
 */
export function createRecords(fs: LibraryFs) {
  const readText = async (): Promise<string | null> => {
    try {
      const isThere = (await listFolder(fs, LIBRARY_DIR)).some(({ name }) => name === NAME);
      return isThere ? new TextDecoder().decode(await fs.readFile(PATH)) : null;
    } catch (cause) {
      throw new Error(t('What became of your custom items can’t be read. Try again'), { cause });
    }
  };

  const read = async (): Promise<Records> => {
    const text = await readText();
    if (text === null) return NO_RECORDS;
    try {
      return parseRecords(text);
    } catch (error) {
      // Nothing can be made of it any more, now or later.
      console.error('What became of the custom items is not valid:', error);
      return NO_RECORDS;
    }
  };
  return {
    read,
    async change(edit: (records: Records) => Partial<Records>): Promise<Records> {
      const records = await read();
      const next = { ...records, ...edit(records) };
      const bytes = new TextEncoder().encode(JSON.stringify(next, null, 2));
      try {
        await fs.writeFile(NEW_PATH, Buffer.from(bytes));
        await fs.move(NEW_PATH, PATH);
      } catch (cause) {
        throw new Error(t('What became of your custom items can’t be written. Try again'), {
          cause,
        });
      }
      return next;
    },
  };
}
