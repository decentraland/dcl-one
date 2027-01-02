import type { Storage } from '../../../logic/storage';
import { createInMemoryStorage } from '../../../logic/storage';
import { openMyLevels, openScene, writeShared } from './library.testing';

vi.mock('../../../logic/config', async importOriginal => ({
  ...((await importOriginal()) as object),
  getConfig: () => ({ locale: 'es' }),
}));

const LOST =
  'Apuntaba a una entidad de la escena en la que se creó. Elige otra después de colocarlo.';

describe('when the notes of My levels are read in Spanish', () => {
  let shared: Storage;

  const readNote = async (note: unknown) => {
    await writeShared(shared, '~my-levels/converted.json', { items: {}, notes: { door: note } });
    const { mine } = await openMyLevels(await openScene({}, shared));
    const text = mine.getState().notes.get('door');
    mine.dispose();
    return text;
  };

  beforeEach(() => {
    shared = createInMemoryStorage();
  });

  it.each([
    [{ lostReferences: true }, LOST],
    [
      { missing: ['door.png'] },
      'Faltaba door.png cuando se guardó, así que puede que no se vea bien.',
    ],
    [
      { lostReferences: true, missing: ['a.png', 'b.png'] },
      `${LOST} Faltaban a.png, b.png cuando se guardó, así que puede que no se vea bien.`,
    ],
  ])('should tell %j in Spanish', async (note, text) => {
    expect(await readNote(note)).toBe(text);
  });

  it('should show a note that was saved as text as it is', async () => {
    const text = '{door}.png was missing when it was saved, so it may not look right.';
    expect(await readNote(text)).toBe(text);
  });
});
