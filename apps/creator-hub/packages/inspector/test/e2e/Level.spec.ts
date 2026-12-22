import { App } from './pageObjects/App';
import { Hierarchy } from './pageObjects/Hierarchy';
import { Level } from './pageObjects/Level';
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
    await Level.button('Cobblestone texture').click();

    await expect(Level.button('Remove texture')).toBeVisible();
    await expect.poll(() => Level.count('Textures')).toBe(1);
  });

  test('delete the duplicate and undo it', async () => {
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

    await Level.tool('Push / pull');
    await expect(Level.button('Cut out')).toBeHidden();
    await Level.pick(await Level.at(0.5, 0.55), true);
    await Level.button('Cut out').click();
    await expect.poll(() => Level.count('Entities')).toBe(entities);

    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Level.count('Entities')).toBe(entities + 1);
  });

  test('draw a cylinder and shade a face smooth', async () => {
    // Free ground near the camera: inside the parcels whatever the viewport's shape.
    await Level.draw('Cylinder', await Level.at(0.44, 0.78), await Level.at(0.48, 0.84), 40);
    await expect(Hierarchy.getId('Cylinder')).resolves.toBeGreaterThan(0);

    // The top, picked by drawing, starts flat.
    await page.getByText('Shading', { exact: true }).click();
    const smooth = page.getByRole('checkbox', { name: 'Smooth' });
    await expect(smooth).not.toBeChecked();
    await smooth.click();
    await expect(smooth).toBeChecked();
    await Level.close();
  });
});
