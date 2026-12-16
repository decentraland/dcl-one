import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getContentHash } from '../../utils/hash';
import { findEditedFiles } from './edited-files';
import type { PlacedItem } from './find';
import { NEW_ARROW, NEW_BUTTON, OLD_ARROW, OLD_BUTTON } from './test-utils';

vi.mock('../../logic/config', () => ({
  getConfig: () => ({ contentUrl: 'https://content.example' }),
}));

const encode = (text: string) => new TextEncoder().encode(text);

describe('findEditedFiles', () => {
  const scene = new Map<string, string>();
  const published = new Set<string>();
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const dataLayer = {
    getFile: async ({ path }: { path: string }) => {
      const file = scene.get(path);
      if (file === undefined) throw new Error(`No file at ${path}`);
      return { content: encode(file) };
    },
  };

  const placed = (asset: PlacedItem['asset'], placedFrom: PlacedItem['placedFrom']) =>
    ({
      asset,
      placedFrom,
      folder: `assets/asset-packs/${asset.name.toLowerCase().replace(' ', '_')}`,
    }) as PlacedItem;
  const button = placed(
    { ...NEW_BUTTON, contents: { ...NEW_BUTTON.contents, 'Button.ts': 'hash-new' } },
    OLD_BUTTON,
  );
  const BUTTON_SCRIPT = 'assets/asset-packs/big_button/Button.ts';

  beforeEach(() => {
    fetchMock.mockImplementation(async url => {
      const ok = published.has(url.split('/').pop()!);
      return { ok, status: ok ? 200 : 403 } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    scene.clear();
    published.clear();
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('should name a script that no version of the item had, once for all its copies', async () => {
    scene.set(BUTTON_SCRIPT, 'edited');

    expect(await findEditedFiles(dataLayer, [button, button])).toEqual([
      { item: 'Big Button', path: BUTTON_SCRIPT },
    ]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://content.example/contents/${await getContentHash(encode('edited'))}`,
      { method: 'HEAD' },
    );
  });

  it('should leave out a script that is as an earlier version had it', async () => {
    scene.set(BUTTON_SCRIPT, 'version 1');
    published.add(await getContentHash(encode('version 1')));

    expect(await findEditedFiles(dataLayer, [button])).toEqual([]);
  });

  it('should leave out a script that the scene does not have yet', async () => {
    expect(await findEditedFiles(dataLayer, [button])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('should name an edited script that the new version no longer uses', async () => {
    scene.set('assets/asset-packs/arrow/Showable.ts', 'edited');

    expect(await findEditedFiles(dataLayer, [placed(NEW_ARROW, OLD_ARROW)])).toEqual([
      { item: 'Arrow', path: 'assets/asset-packs/arrow/Showable.ts' },
    ]);
  });

  it('should name a model that the creator replaced, and not one as the item has it', async () => {
    const contents = {
      ...NEW_BUTTON.contents,
      'model.glb': 'hash-new-model',
      'click.mp3': await getContentHash(encode('click')),
    };
    const item = placed({ ...NEW_BUTTON, contents }, OLD_BUTTON);
    scene.set('assets/asset-packs/big_button/model.glb', 'my model');
    scene.set('assets/asset-packs/big_button/click.mp3', 'click');

    expect(await findEditedFiles(dataLayer, [item])).toEqual([
      { item: 'Big Button', path: 'assets/asset-packs/big_button/model.glb' },
    ]);
  });

  it("should leave out the files that are not the creator's to change", async () => {
    scene.set('assets/asset-packs/big_button/composite.json', 'older');
    scene.set('assets/asset-packs/big_button/thumbnail.png', 'older');
    const contents = { ...NEW_BUTTON.contents, 'thumbnail.png': 'hash-thumbnail' };

    expect(
      await findEditedFiles(dataLayer, [placed({ ...NEW_BUTTON, contents }, OLD_BUTTON)]),
    ).toEqual([]);
  });

  it('should not call a script edited when the catalog does not answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    scene.set(BUTTON_SCRIPT, 'edited');
    fetchMock.mockResolvedValue({ ok: false, status: 500 } as Response);

    expect(await findEditedFiles(dataLayer, [button])).toEqual([]);
  });
});
