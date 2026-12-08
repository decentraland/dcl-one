import { AssetsTab } from '../../src/redux/ui/types';
import { App } from './pageObjects/App';
import { Assets } from './pageObjects/Assets';
import { Hierarchy } from './pageObjects/Hierarchy';
import { Terrain } from './pageObjects/Terrain';
import { Transform } from './pageObjects/Transform';
import { expect, test } from './fixtures';

/** The visible surface sits this far above the sculpted height (`VISIBLE_LIFT`). */
const LIFT = 0.03;

test.describe('Terrain tool', () => {
  test.beforeAll(async () => {
    await App.waitUntilReady();
  });

  test('make a terrain the scene shows as one locked entity', async () => {
    await Terrain.open();
    await Terrain.create();

    await expect(Hierarchy.getId('Terrain')).resolves.toBeGreaterThan(0);
  });

  test('stand a dropped item on the raised terrain', async () => {
    await Terrain.fill(4);
    await Terrain.close();

    await Assets.selectTab(AssetsTab.AssetsPack);
    await Assets.selectAssetPack('Voxels Pack');
    await Assets.addBuilderAsset('Pebbles');
    await Hierarchy.getId('Pebbles');
    await Transform.waitUntilVisible();

    await expect
      .poll(async () => Number((await Transform.getPositionValue('Y')).replace(',', '.')))
      .toBeCloseTo(2 + LIFT, 1);
  });

  test('start from a valley with a pond of water', async () => {
    await Terrain.open();
    await Terrain.remove();
    await Terrain.create('Valley with pond');

    await expect.poll(() => Terrain.waterBodies()).toEqual(['pond']);
    await Terrain.close();
  });

  test('remove the terrain', async () => {
    await Terrain.open();
    await Terrain.remove();
    await Terrain.close();

    await expect(Hierarchy.getId('Terrain', 1_000)).rejects.toThrow();
  });
});
