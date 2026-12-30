import { LIBRARY_DIR, type LibraryFs } from './store';

/** What is known about the custom items of the user, and what was chosen for My levels. */
export type Records = {
  /** The items that became a level once. One that was deleted since doesn't come back. */
  done: string[];
  /** The items that can't be used, whose cards were put away. */
  hidden: string[];
  /** What the creator should know about a level that was an item, by its id. */
  notes: Record<string, string>;
  /** Whether the creator read that the items are now here. */
  isNoticeRead: boolean;
  /** Whether the last level that was created was also saved to My levels. */
  savesNewLevels: boolean;
};

const PATH = `${LIBRARY_DIR}/converted.json`;
const NEW_PATH = `${LIBRARY_DIR}/~converted.json`;

export const NO_RECORDS: Records = {
  done: [],
  hidden: [],
  notes: {},
  isNoticeRead: false,
  savesNewLevels: false,
};

/** Reads and changes the records, which another window can have changed too. */
export function createRecords(fs: LibraryFs) {
  const read = async (): Promise<Records> => {
    if (!(await fs.existFile(PATH))) return NO_RECORDS;
    try {
      const text = new TextDecoder().decode(await fs.readFile(PATH));
      return { ...NO_RECORDS, ...(JSON.parse(text) as Partial<Records>) };
    } catch (error) {
      // The items become levels again, which loses nothing.
      console.error('Failed to read what became of the custom items:', error);
      return NO_RECORDS;
    }
  };
  return {
    read,
    async change(edit: (records: Records) => Partial<Records>): Promise<Records> {
      const records = await read();
      const next = { ...records, ...edit(records) };
      const bytes = new TextEncoder().encode(JSON.stringify(next, null, 2));
      await fs.writeFile(NEW_PATH, Buffer.from(bytes));
      await fs.move(NEW_PATH, PATH);
      return next;
    },
  };
}
