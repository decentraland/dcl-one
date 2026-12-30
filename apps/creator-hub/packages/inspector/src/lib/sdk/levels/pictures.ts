import type { FileSystemInterface } from '../../data-layer/types';
import { EDITOR_DIR } from './drafts';
import { toFileName } from './format';
import type { Level } from './level';

/** `--level-picture`, the color of a card: a picture on it has no edge. */
export const PICTURE_BACKDROP = '#35424f';

const getFileName = (id: string) => `${toFileName(id)}.jpg`;

/** The picture of a level of the scene, or null when it has none. */
export async function readPicture(fs: FileSystemInterface, id: string): Promise<Uint8Array | null> {
  const path = `${EDITOR_DIR}/${getFileName(id)}`;
  return (await fs.existFile(path)) ? await fs.readFile(path) : null;
}

/** The pictures on the cards. They are the editor's own files, no part of the scene. */
export function createPictures(fs: FileSystemInterface) {
  let urls: ReadonlyMap<string, string> = new Map();

  const set = (id: string, bytes: Uint8Array) => {
    const before = urls.get(id);
    if (before) URL.revokeObjectURL(before);
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }));
    urls = new Map(urls).set(id, url);
  };

  return {
    /** The address of each one, by the id of its level. Another map after each change. */
    getAll: () => urls,
    async load(levels: Iterable<Pick<Level, 'id'>>): Promise<void> {
      if (!(await fs.existFile(EDITOR_DIR))) return;
      const names = new Set((await fs.readdir(EDITOR_DIR)).map(({ name }) => name));
      const ids = [...levels].map(({ id }) => id).filter(id => names.has(getFileName(id)));
      await Promise.all(
        ids.map(async id => set(id, await fs.readFile(`${EDITOR_DIR}/${getFileName(id)}`))),
      );
    },
    async copy(from: string, to: string): Promise<void> {
      const path = `${EDITOR_DIR}/${getFileName(from)}`;
      if (urls.has(from)) await this.write(to, await fs.readFile(path));
    },
    async write(id: string, bytes: Uint8Array): Promise<void> {
      set(id, bytes);
      await fs.writeFile(`${EDITOR_DIR}/${getFileName(id)}`, bytes as Buffer);
    },
    dispose() {
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls = new Map();
    },
  };
}
