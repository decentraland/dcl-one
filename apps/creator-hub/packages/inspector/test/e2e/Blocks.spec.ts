import { App } from './pageObjects/App';
import { Hierarchy } from './pageObjects/Hierarchy';
import { Blocks } from './pageObjects/Blocks';
import { Terrain } from './pageObjects/Terrain';
import { Transform } from './pageObjects/Transform';
import { expect, navUrl, test } from './fixtures';

/** A box's triangles: 12 drawn and 12 in its collider. */
const BOX = 24;

/** The window the other specs run in. */
let fullSize: ReturnType<typeof page.viewportSize> = null;

test.beforeAll(async () => {
  // CI draws every pixel without a GPU. These tests wait on many frames of the viewport, and at
  // CI's full window size they alone take half of the suite's time limit.
  fullSize = page.viewportSize();
  await page.setViewportSize({ width: 1280, height: 720 });
});

test.afterAll(async () => {
  if (fullSize) await page.setViewportSize(fullSize);
  // Whatever a failure here left, later specs get a fresh scene.
  await page.goto(navUrl, { timeout: 90_000 });
  await App.waitUntilReady();
});

test.describe('Blocks', () => {
  test.beforeAll(async () => {
    // Specs share one page: start from the scene and camera a fresh load gives. Only this
    // spec turns the experimental tool on; every other spec runs as creators have it today.
    await page.goto(`${navUrl}&experimentalTools=dcl.blocks`, { timeout: 90_000 });
    await App.waitUntilReady();
  });

  test('draw a box as one entity', async () => {
    await Blocks.open();
    await Blocks.draw('Box', await Blocks.at(0.5, 0.55), await Blocks.at(0.58, 0.65), 40);

    await expect(Hierarchy.getId('Block')).resolves.toBeGreaterThan(0);
    await expect.poll(() => Blocks.count('Triangles')).toBe(BOX);
  });

  test('share one file between a block and its duplicate', async () => {
    const files = await Blocks.count('Files');
    await Blocks.button('Duplicate').click();

    await expect.poll(() => Blocks.count('Triangles')).toBe(2 * BOX);
    await expect(Blocks.count('Files')).resolves.toBe(files);
  });

  test('put a texture on the selected face', async () => {
    await Blocks.tool('Paint');
    await Blocks.choose('Stone');
    await Blocks.button('Cobblestone texture').click();

    await expect(Blocks.button('Remove texture')).toBeVisible();
    await expect.poll(() => Blocks.count('Textures')).toBe(1);

    // The grey of the other faces tints it; the texture's own colours come back after.
    await Blocks.button('Colour #c4c4c4').click();
    await expect(Blocks.button('No tint')).toHaveAttribute('aria-pressed', 'false');
    await Blocks.button('No tint').click();
    await expect(Blocks.button('No tint')).toHaveAttribute('aria-pressed', 'true');
  });

  test('delete the duplicate and undo it', async () => {
    await Blocks.tool('Push / pull');
    await Blocks.button('Delete').click();
    await expect.poll(() => Blocks.count('Triangles')).toBe(BOX);

    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Blocks.count('Triangles')).toBe(2 * BOX);
  });

  test('open a block from its Edit shape button', async () => {
    await Blocks.close();
    await Hierarchy.select(await Hierarchy.getId('Block'));
    await page.getByRole('button', { name: 'Edit shape' }).click();

    await expect(Blocks.button('Duplicate')).toBeVisible();
    await Blocks.close();
  });

  test('cut a block out of another, as one undo step', async () => {
    await Blocks.open();
    const entities = await Blocks.count('Entities');
    // From the ground before the first block into it, lower than that block.
    await Blocks.draw('Box', await Blocks.at(0.53, 0.72), await Blocks.at(0.555, 0.58), 20);
    await expect.poll(() => Blocks.count('Entities')).toBe(entities + 1);

    await Blocks.tool('Combine');
    await expect(Blocks.button('Cut out')).toBeDisabled();
    await Blocks.pick(await Blocks.at(0.5, 0.55));
    // The one just drawn was picked first: it would stay.
    await Blocks.button('Swap').click();
    await Blocks.button('Cut out').click();
    await expect.poll(() => Blocks.count('Entities')).toBe(entities);

    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Blocks.count('Entities')).toBe(entities + 1);
  });

  test('bevel a block, and repeat it as one undo step', async () => {
    const triangles = await Blocks.count('Triangles');
    // Well inside a top, so the bevel leaves this point on the block.
    const top = await Blocks.at(0.54, 0.58);
    await Blocks.tool('Bevel');
    await Blocks.drag(top, { x: top.x, y: top.y - 15 });
    await expect.poll(() => Blocks.count('Triangles')).toBeGreaterThan(triangles);

    const [entities, files] = [await Blocks.count('Entities'), await Blocks.count('Files')];
    await Blocks.tool('Repeat');
    await Blocks.drag(top, await Blocks.at(0.7, 0.45));
    await expect.poll(() => Blocks.count('Entities')).toBeGreaterThan(entities);
    await expect(Blocks.count('Files')).resolves.toBe(files);

    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Blocks.count('Entities')).toBe(entities);
  });

  test('put up a railing', async () => {
    await Blocks.tool('Railing');
    await Blocks.drag(await Blocks.at(0.4, 0.75), await Blocks.at(0.48, 0.84));
    await expect(Hierarchy.getId('Railing')).resolves.toBeGreaterThan(0);
  });

  test('repeat an item of the scene as a railing', async () => {
    await Blocks.tool('Railing');
    await Blocks.choose('An item');
    // Picked in the entity list, which leaves Blocks open.
    await Hierarchy.select(await Hierarchy.getId('Railing'));
    await expect(Blocks.button(/^Repeats Railing/)).toBeVisible();

    const entities = await Blocks.count('Entities');
    await Blocks.drag(await Blocks.at(0.6, 0.6), await Blocks.at(0.7, 0.65));
    await expect.poll(() => Blocks.count('Entities')).toBeGreaterThan(entities);
    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(() => Blocks.count('Entities')).toBe(entities);
    await Blocks.choose('Posts and rails');
  });

  test('move a block with the editor’s move tool, and go on with Blocks', async () => {
    await page.getByTitle('Translation tool').click();
    await expect(page.getByRole('group', { name: 'Move blocks' })).toBeVisible();
    await Hierarchy.select(await Hierarchy.getId('Block'));
    await expect(page.getByTitle('Translation tool')).toHaveClass(/active/);

    await Blocks.tool('Push / pull');
    await expect(page.getByTitle('Translation tool')).not.toHaveClass(/active/);
    // The block selected there is the one Blocks works on.
    await expect(Blocks.button('Duplicate')).toBeVisible();
  });

  test('draw a cylinder and shade a face smooth', async () => {
    // Free ground behind the blocks: clear of the railings, and well inside the parcels, so a
    // slightly different viewport does not move it off them.
    await Blocks.draw('Cylinder', await Blocks.at(0.6, 0.42), await Blocks.at(0.64, 0.47), 40);
    await expect(Hierarchy.getId('Cylinder')).resolves.toBeGreaterThan(0);

    // The top, picked by drawing, starts flat.
    await Blocks.tool('Paint');
    await Blocks.button('More settings').click();
    const smooth = page.getByRole('checkbox', { name: 'Smooth' });
    await expect(smooth).not.toBeChecked();
    await smooth.click();
    await expect(smooth).toBeChecked();
    await Blocks.close();
  });
});

test.describe('Blocks on a terrain', () => {
  const positionY = async (name: string) => {
    await Hierarchy.select(await Hierarchy.getId(name));
    await Transform.waitUntilVisible();
    return Number((await Transform.getPositionValue('Y')).replace(',', '.'));
  };

  test.beforeAll(async () => {
    await page.goto(`${navUrl}&experimentalTools=dcl.terrain,dcl.blocks`, { timeout: 90_000 });
    await App.waitUntilReady();
    await Terrain.open();
    await Terrain.create();
    await Terrain.fill(4);
  });

  test('draw a box on the raised ground, straight from the terrain tool', async () => {
    await Blocks.open();
    await Blocks.draw('Box', await Blocks.at(0.5, 0.55), await Blocks.at(0.58, 0.65), 40);
    await Blocks.close();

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
    await Blocks.open();
    await Blocks.draw('Cylinder', await Blocks.at(0.44, 0.78), await Blocks.at(0.48, 0.84), 40);
    await Blocks.close();
    await expect.poll(() => positionY('Cylinder')).toBe(2);
  });
});
