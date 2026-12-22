import { App } from './pageObjects/App';
import { Hierarchy } from './pageObjects/Hierarchy';
import { Level } from './pageObjects/Level';
import { Terrain } from './pageObjects/Terrain';
import { Transform } from './pageObjects/Transform';
import { expect, navUrl, test } from './fixtures';

/** A box's triangles: 12 drawn and 12 in its collider. */
const BOX = 24;

test.describe('Level editor', () => {
  test.beforeAll(async () => {
    // Specs share one page: start from the scene and camera a fresh load gives. Only this
    // spec turns the experimental tool on; every other spec runs as creators have it today.
    await page.goto(`${navUrl}&experimentalTools=dcl.level`, { timeout: 90_000 });
    await App.waitUntilReady();
  });

  test.afterAll(async () => {
    // Whatever a failure here left, later specs get a fresh scene.
    await page.goto(navUrl, { timeout: 90_000 });
    await App.waitUntilReady();
  });

  test('draw a box as one entity', async () => {
    await Level.open();
    await Level.draw('Box', await Level.at(0.5, 0.55), await Level.at(0.58, 0.65), 40);

    await expect(Hierarchy.getId('Block')).resolves.toBeGreaterThan(0);
    await expect.poll(() => Level.count('Triangles')).toBe(BOX);
  });

  test('share one file between a block and its duplicate', async () => {
    const files = await Level.count('Files');
    await Level.button('Duplicate').click();

    await expect.poll(() => Level.count('Triangles')).toBe(2 * BOX);
    await expect(Level.count('Files')).resolves.toBe(files);
  });

  test('put a texture on the selected face', async () => {
    await Level.tool('Paint');
    await Level.button('Cobblestone texture').click();

    await expect(Level.button('Remove texture')).toBeVisible();
    await expect.poll(() => Level.count('Textures')).toBe(1);

    // The grey of the other faces tints it; the texture's own colours come back after.
    await Level.button('Colour #c4c4c4').click();
    await expect(Level.button('No tint')).toHaveAttribute('aria-pressed', 'false');
    await Level.button('No tint').click();
    await expect(Level.button('No tint')).toHaveAttribute('aria-pressed', 'true');
  });

  test('delete the duplicate and undo it', async () => {
    await Level.tool('Push / pull');
    await Level.button('Delete').click();
    await expect.poll(() => Level.count('Triangles')).toBe(BOX);

    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Level.count('Triangles')).toBe(2 * BOX);
  });

  test('open a block from its Edit shape button', async () => {
    await Level.close();
    await Hierarchy.select(await Hierarchy.getId('Block'));
    await page.getByRole('button', { name: 'Edit shape' }).click();

    await expect(Level.button('Duplicate')).toBeVisible();
    await Level.close();
  });

  test('cut a block out of another, as one undo step', async () => {
    await Level.open();
    const entities = await Level.count('Entities');
    // From the ground before the first block into it, lower than that block.
    await Level.draw('Box', await Level.at(0.53, 0.72), await Level.at(0.555, 0.58), 20);
    await expect.poll(() => Level.count('Entities')).toBe(entities + 1);

    await Level.tool('Combine');
    await expect(Level.button('Cut out')).toBeDisabled();
    await Level.pick(await Level.at(0.5, 0.55));
    await Level.button('Cut out').click();
    await expect.poll(() => Level.count('Entities')).toBe(entities);

    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Level.count('Entities')).toBe(entities + 1);
  });

  test('bevel a block, and repeat it as one undo step', async () => {
    const triangles = await Level.count('Triangles');
    // Well inside a top, so the bevel leaves this point on the block.
    const top = await Level.at(0.54, 0.58);
    await Level.tool('Bevel');
    await Level.drag(top, { x: top.x, y: top.y - 15 });
    await expect.poll(() => Level.count('Triangles')).toBeGreaterThan(triangles);

    const [entities, files] = [await Level.count('Entities'), await Level.count('Files')];
    await Level.tool('Repeat');
    await Level.drag(top, await Level.at(0.7, 0.45));
    await expect.poll(() => Level.count('Entities')).toBeGreaterThan(entities);
    await expect(Level.count('Files')).resolves.toBe(files);

    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Level.count('Entities')).toBe(entities);
  });

  test('put up a railing', async () => {
    await Level.tool('Railing');
    await Level.drag(await Level.at(0.4, 0.75), await Level.at(0.48, 0.84));
    await expect(Hierarchy.getId('Railing')).resolves.toBeGreaterThan(0);
  });

  test('draw a cylinder and shade a face smooth', async () => {
    // Free ground near the camera: inside the parcels whatever the viewport's shape.
    await Level.draw('Cylinder', await Level.at(0.44, 0.78), await Level.at(0.48, 0.84), 40);
    await expect(Hierarchy.getId('Cylinder')).resolves.toBeGreaterThan(0);

    // The top, picked by drawing, starts flat.
    await Level.tool('Paint');
    await Level.button('More settings').click();
    const smooth = page.getByRole('checkbox', { name: 'Smooth' });
    await expect(smooth).not.toBeChecked();
    await smooth.click();
    await expect(smooth).toBeChecked();
    await Level.close();
  });
});

test.describe('Level editor on a terrain', () => {
  const positionY = async (name: string) => {
    await Hierarchy.select(await Hierarchy.getId(name));
    await Transform.waitUntilVisible();
    return Number((await Transform.getPositionValue('Y')).replace(',', '.'));
  };

  test.beforeAll(async () => {
    await page.goto(`${navUrl}&experimentalTools=dcl.terrain,dcl.level`, { timeout: 90_000 });
    await App.waitUntilReady();
    await Terrain.open();
    await Terrain.create();
    await Terrain.fill(4);
  });

  test.afterAll(async () => {
    await page.goto(navUrl, { timeout: 90_000 });
    await App.waitUntilReady();
  });

  test('draw a box on the raised ground, straight from the terrain tool', async () => {
    await Level.open();
    await Level.draw('Box', await Level.at(0.5, 0.55), await Level.at(0.58, 0.65), 40);
    await Level.close();

    await expect.poll(() => positionY('Block')).toBe(2);
  });

  test('leave the block where it is when the ground changes, and undo across both tools', async () => {
    await Terrain.open();
    await Terrain.fill(0);
    await Terrain.close();
    await expect.poll(() => positionY('Block')).toBe(2);

    const undo = page.getByRole('button', { name: /^Undo/ }).first();
    await undo.click();
    // The ground is back at 2 m: a second block stands on it.
    await Level.open();
    await Level.draw('Cylinder', await Level.at(0.44, 0.78), await Level.at(0.48, 0.84), 40);
    await Level.close();
    await expect.poll(() => positionY('Cylinder')).toBe(2);
  });
});
