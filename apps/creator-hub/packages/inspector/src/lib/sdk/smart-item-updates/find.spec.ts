import { beforeEach, describe, expect, it } from 'vitest';

import { EditorComponentNames } from '../components';
import { ROOT } from '../tree';
import { hasOutdatedCopies } from './find';
import {
  composite,
  createAsset,
  createScene,
  NEW_BUTTON,
  NEW_SIGN,
  OLD_BUTTON,
  OLD_SIGN,
} from './test-utils';

describe('findOutdatedItems', () => {
  let scene: ReturnType<typeof createScene>;

  beforeEach(() => {
    scene = createScene();
  });

  it('should find an item placed from a lower version than the catalog has', async () => {
    const root = scene.place(NEW_BUTTON, OLD_BUTTON);

    expect(await scene.find(NEW_BUTTON)).toMatchObject([
      { root, version: 1, folder: 'assets/asset-packs/big_button' },
    ]);
  });

  it('should leave alone an item that has the version of the catalog', async () => {
    scene.place(NEW_BUTTON, NEW_BUTTON.composite);

    expect(await scene.find(NEW_BUTTON)).toEqual([]);
  });

  it('should leave alone an item whose version in the catalog is 1', async () => {
    const asset = createAsset('Big Button', { ...NEW_BUTTON.composite, version: 1 });
    scene.place(asset, OLD_BUTTON);

    expect(await scene.find(asset)).toEqual([]);
  });

  it.each([1001, 1e7, 2.5])(
    'should leave alone an item whose version in the catalog is %s',
    async version => {
      const asset = createAsset('Big Button', { ...NEW_BUTTON.composite, version });
      scene.place(asset, OLD_BUTTON);

      expect(await scene.find(asset)).toEqual([]);
    },
  );

  it('should take as version 1 an item that says nothing about its version', async () => {
    scene.place(NEW_BUTTON, OLD_BUTTON);
    scene.files.clear();

    expect(await scene.find(NEW_BUTTON)).toMatchObject([{ version: 1, placedFrom: null }]);
  });

  it('should go by the version recorded on the item over the one of its folder', async () => {
    scene.place(NEW_BUTTON, NEW_BUTTON.composite, { recorded: true });
    const old = scene.place(NEW_BUTTON, OLD_BUTTON, { recorded: true });

    expect((await scene.find(NEW_BUTTON)).map(({ root }) => root)).toEqual([old]);
  });

  it('should not compare a copy with the composite of another version in its folder', async () => {
    const recent = scene.place(NEW_BUTTON, NEW_BUTTON.composite, { recorded: true });
    const old = scene.place(NEW_BUTTON, OLD_BUTTON);
    const latest = createAsset('Big Button', { ...NEW_BUTTON.composite, version: 3 });

    expect(await scene.find(latest)).toEqual([
      expect.objectContaining({ root: recent, version: 2, placedFrom: null }),
      expect.objectContaining({ root: old, version: 1, placedFrom: expect.anything() }),
    ]);
  });

  it('should compare each copy with the composite of its own version', async () => {
    const recent = scene.place(NEW_BUTTON, NEW_BUTTON.composite, { recorded: true });
    const old = scene.place(NEW_BUTTON, OLD_BUTTON);
    scene.files.set('assets/asset-packs/big_button/composite.v2.json', NEW_BUTTON.composite);
    const latest = createAsset('Big Button', { ...NEW_BUTTON.composite, version: 3 });

    expect(await scene.find(latest)).toEqual([
      expect.objectContaining({
        root: recent,
        placedFrom: expect.objectContaining({ version: 2 }),
      }),
      expect.objectContaining({
        root: old,
        placedFrom: expect.objectContaining({ version: OLD_BUTTON.version }),
      }),
    ]);
  });

  it('should find every copy of an item once, whatever its parts', async () => {
    const first = scene.place(NEW_SIGN, OLD_SIGN);
    const second = scene.place(NEW_SIGN, OLD_SIGN, { parent: first });

    expect((await scene.find(NEW_SIGN)).map(({ root }) => root)).toEqual([first, second]);
  });

  it('should not take the model of an item used on its own for the item', async () => {
    scene.place(NEW_BUTTON, OLD_BUTTON);
    const root = scene.place(NEW_BUTTON, OLD_BUTTON);
    for (const name of [
      'core::PointerEvents',
      EditorComponentNames.Actions,
      EditorComponentNames.Triggers,
      'core-schema::Sync-Components',
    ]) {
      scene.remove(root, name);
    }

    expect((await scene.find(NEW_BUTTON)).map(item => item.root)).not.toContain(root);
  });

  it('should leave alone an item inside a custom item', async () => {
    const root = scene.place(NEW_BUTTON, OLD_BUTTON);
    scene.set(root, EditorComponentNames.CustomAsset, { assetId: 'custom' });

    expect(await scene.find(NEW_BUTTON)).toEqual([]);
  });

  describe('when the name of the item has a slash and its root has nothing of its own', () => {
    const parts = {
      'core::Transform': { 513: { parent: 0 }, 514: { parent: 0 } },
      'core::GltfContainer': {
        513: { src: '{assetPath}/closed.glb' },
        514: { src: '{assetPath}/open.glb' },
      },
      'core-schema::Name': { 0: 'Sign', 513: 'Closed', 514: 'Open' },
    };
    const asset = createAsset('Open/Closed Sign', composite(2, parts));

    it('should find the item by its parts', async () => {
      const root = scene.place(asset, composite(1, parts));

      expect(root).not.toBe(ROOT);
      expect(await scene.find(asset)).toMatchObject([
        { root, folder: 'assets/asset-packs/open/closed_sign' },
      ]);
    });
  });
});

describe('hasOutdatedCopies', () => {
  it('should tell whether the scene has older copies of the item', async () => {
    const scene = createScene();
    scene.place(NEW_BUTTON, OLD_BUTTON);

    expect(await hasOutdatedCopies(scene.engine, scene.dataLayer, NEW_BUTTON)).toBe(true);
    expect(await hasOutdatedCopies(scene.engine, scene.dataLayer, NEW_SIGN)).toBe(false);
  });
});
