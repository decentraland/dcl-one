import { type Page } from 'playwright';
import { AssetsTab } from '../../src/redux/ui/types';
import { App } from './pageObjects/App';
import { Assets } from './pageObjects/Assets';
import { Hierarchy } from './pageObjects/Hierarchy';
import { installMouseHelper } from './utils/install-mouse-helper';
import { expect, test } from './fixtures';

declare const page: Page;

test.describe('Assets', () => {
  test.beforeAll(async () => {
    await installMouseHelper(page);
    await App.waitUntilReady();
  });

  test('Drag asset from file system into renderer', async () => {
    await expect(Hierarchy.getId('example.glb')).rejects.toThrow();

    await Assets.selectTab(AssetsTab.FileSystem);
    await Assets.openFolder('Models');
    await Assets.openFolder('Models/example');

    await Assets.addFileSystemAsset('Models/example/model.glb');

    await expect(Hierarchy.getId('model.glb')).resolves.toBeGreaterThanOrEqual(152);
  });

  test('Drag asset from the file system TREE into renderer', async () => {
    const entities = page.locator('.Hierarchy .Tree[data-test-label^="model.glb"]');
    const before = await entities.count();

    await Assets.selectTab(AssetsTab.FileSystem);
    await Assets.addFileSystemAssetFromTree('Models/example/model.glb');

    await entities.nth(before).waitFor({ state: 'attached', timeout: 10_000 });
    await expect(entities.count()).resolves.toBe(before + 1);
  });

  test('Drag asset from Builder into renderer', async () => {
    await expect(Hierarchy.getId('Pebbles')).rejects.toThrow();

    await Assets.selectTab(AssetsTab.AssetsPack);
    await Assets.selectAssetPack('Voxels Pack');
    await Assets.addBuilderAsset('Pebbles');

    await expect(Hierarchy.getId('Pebbles')).resolves.toBeGreaterThanOrEqual(152);
  });

  test('Name tooltip hugs the tile in search results, as in the category view', async () => {
    await Assets.selectTab(AssetsTab.AssetsPack);
    await Assets.goToAssetPacks();
    await Assets.selectAssetPack('Voxels Pack');

    const category = await Assets.getNameTooltipPlacement('Bookshelf');
    await Assets.search('Bookshelf');
    const search = await Assets.getNameTooltipPlacement('Bookshelf');

    // The tile sits in the first row in both views, so the tooltip opens on the same side...
    expect(category.side).toBeDefined();
    expect(search.side).toBe(category.side);
    expect(Math.abs(search.gap - category.gap)).toBeLessThan(2);
    expect(category.clearsHeaderBy).toBeGreaterThan(0);
    expect(search.clearsHeaderBy).toBeGreaterThan(0);
  });
});
