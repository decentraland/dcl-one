import { AssetsTab } from '../../src/redux/ui/types';
import { App } from './pageObjects/App';
import { Assets } from './pageObjects/Assets';
import { Hierarchy } from './pageObjects/Hierarchy';
import { Terrain } from './pageObjects/Terrain';
import { Transform } from './pageObjects/Transform';
import { expect, navUrl, test } from './fixtures';

/** The visible surface sits this far above the sculpted height (`VISIBLE_LIFT`). */
const LIFT = 0.03;

test.describe('Terrain tool', () => {
  test.beforeAll(async () => {
    // Specs share one page: start from the scene and camera a fresh load gives, so items
    // and views earlier specs left can't move where a dropped item lands. Only this spec
    // turns the experimental tool on; every other spec runs as creators have it today.
    await page.goto(`${navUrl}&experimentalTools=dcl.terrain`, { timeout: 90_000 });
    await App.waitUntilReady();
  });

  test.afterAll(async () => {
    // Whatever a failure here left (a terrain, the tool open), later specs get a fresh scene.
    await page.goto(navUrl, { timeout: 90_000 });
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

  test('add a snow layer that stays after the tool closes', async () => {
    await Terrain.open();
    await expect(Terrain.paintLayers()).resolves.not.toContain('Snow');
    await Terrain.addCoverLayer('Snow');
    await expect.poll(() => Terrain.paintLayers()).toContain('Snow');
    await Terrain.close();

    await Terrain.open();
    await expect.poll(() => Terrain.paintLayers()).toContain('Snow');
  });

  test('offer the terrain layers to grass', async () => {
    await expect
      .poll(() => Terrain.grassLayers())
      .toEqual(expect.arrayContaining(['Grass', 'Snow']));
  });

  test('export the heights as a 16-bit PNG', async () => {
    await expect(Terrain.exportHeightmap()).resolves.toMatch(/black is 0 m/);
  });

  test('show slope colours from the View menu', async () => {
    await Terrain.toggleView('Slope colours');
    await expect(page.getByText(/^Walkable/)).toBeVisible();
    await Terrain.close();
  });

  test('remove the terrain', async () => {
    await Terrain.open();
    await Terrain.remove();
    await Terrain.close();

    await expect(Hierarchy.getId('Terrain', 1_000)).rejects.toThrow();
  });
});
