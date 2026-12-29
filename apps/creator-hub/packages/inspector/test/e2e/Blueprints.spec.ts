import { type Page } from 'playwright';

import { AssetsTab } from '../../src/redux/ui/types';
import { App } from './pageObjects/App';
import { Blueprints } from './pageObjects/Blueprints';
import { Hierarchy } from './pageObjects/Hierarchy';
import { Inspector } from './pageObjects/Inspector';
import { expect, navUrl, test } from './fixtures';

declare const page: Page;

const ROOT = 0;

/** The entities of the scene with this name, or with it and a number. */
const countNamed = (name: string) =>
  page.locator(`.Hierarchy .Tree[data-test-label^="${name}"]`).count();

/** The row of an entity, with the pointer over it. */
const hoverRow = async (id: number) => {
  const row = page.locator(`.Hierarchy .Tree[data-test-id="${id}"] > .item`);
  await row.hover();
  return row;
};

/** How far the lock and the eye of a row are from its end, while the pointer is over it. */
const readActions = async (id: number) =>
  (await hoverRow(id)).evaluate(item => {
    const end = item.getBoundingClientRect().right;
    return [...item.querySelectorAll('.action-area .action-button')].map(action =>
      Math.round(end - action.getBoundingClientRect().right),
    );
  });

const undo = () => page.locator('.Toolbar .undo').click();
const redo = () => page.locator('.Toolbar .redo').click();

test.describe('Blueprints', () => {
  /** The first copy's own part. */
  let handle: number;

  test.beforeAll(async () => {
    // Specs share one page. Only this one turns blueprints on; the others run as they are today.
    await page.goto(`${navUrl}&experimentalTools=dcl.blueprints`, { timeout: 90_000 });
    await App.waitUntilReady();
  });

  test.afterAll(async () => {
    await page.goto(navUrl, { timeout: 90_000 });
    await App.waitUntilReady();
  });

  test('make a blueprint of a group', async () => {
    await Hierarchy.addChild(ROOT, 'Gate');
    await Hierarchy.addChild(await Hierarchy.getId('Gate'), 'Handle');
    handle = await Hierarchy.getId('Handle');
    await Blueprints.create(await Hierarchy.getId('Gate'), 'Gate');

    await expect(Blueprints.details).toContainText('Copy · 1 in this scene');
    await expect(Blueprints.names()).resolves.toEqual(['Gate']);
  });

  test('place a copy that has every part', async () => {
    await Blueprints.place();

    await expect.poll(() => countNamed('Gate')).toBe(2);
    await expect(Blueprints.details).toContainText('Copy · 2 in this scene');
  });

  test('take the copy away with one undo and bring it back with one redo', async () => {
    await undo();
    await expect.poll(() => countNamed('Gate')).toBe(1);

    await redo();
    await expect.poll(() => countNamed('Gate')).toBe(2);
    await Hierarchy.toggleOpen(await Hierarchy.getId('Gate_2'));
    await expect.poll(() => countNamed('Handle')).toBe(2);
  });

  test('keep the parts of a copy where they are', async () => {
    await Hierarchy.select(handle);

    await expect(Blueprints.details).toContainText('Part of Gate');
    await Hierarchy.openContextMenuItem(handle, 'rename', 'rename');
    await page.keyboard.press('Escape');
    await expect(page.locator('.contexify_item[itemid="delete"]')).toHaveCount(0);
  });

  test('change a part of one copy, and reset it', async () => {
    await Hierarchy.rename(handle, 'Big handle');
    await expect(Blueprints.changes).toHaveText(['NameApply to all']);

    await Blueprints.changes.getByRole('button', { name: 'Reset Name' }).click();

    await expect(Blueprints.changes).toHaveCount(0);
    await expect.poll(() => countNamed('Big handle')).toBe(0);
  });

  test('give a change of one copy to the blueprint and its other copies', async () => {
    await Hierarchy.rename(handle, 'Knob');
    await Blueprints.changes.getByRole('button', { name: 'Apply Name to all copies' }).click();

    await expect.poll(() => countNamed('Knob')).toBe(2);
    await expect(Blueprints.changes).toHaveCount(0);

    // The blueprint goes back with its copies, so the change is once more this copy's own.
    await undo();
    await expect.poll(() => countNamed('Knob')).toBe(1);
    await expect(Blueprints.changes).toHaveCount(1);
    await redo();
    await expect.poll(() => countNamed('Knob')).toBe(2);
    await expect(Blueprints.changes).toHaveCount(0);
  });

  test('edit the original in its own tab, and find every copy changed on the way back', async () => {
    const tabs = page.getByRole('tablist', { name: 'Open in the editor' }).getByRole('tab');
    const gate = await Hierarchy.getId('Gate');
    await page.locator(Hierarchy.getItemAreaSelectorById(gate)).first().dblclick();
    await expect(tabs.last()).toHaveText('Gate');
    await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');

    // The scene's tree stays behind the tab's, out of sight.
    const parts = page.locator('.Hierarchy .Tree:visible');
    await expect(parts.filter({ hasText: 'Gate' })).toHaveCount(1);
    await parts.and(page.locator('[data-test-label="Knob"]')).click({ button: 'right' });
    await page.locator('.contexify_item[itemid="rename"]').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Pull');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Close Gate, not saved' })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.getByRole('button', { name: 'Close Gate', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+w');

    await expect(tabs).toHaveCount(1);
    await expect.poll(() => countNamed('Gate')).toBe(2);
    await expect.poll(() => countNamed('Pull')).toBe(2);
  });

  test('put a blueprint inside another', async () => {
    await Hierarchy.addChild(ROOT, 'Wall');
    await Hierarchy.setParent(await Hierarchy.getId('Gate_2'), await Hierarchy.getId('Wall'));
    await Blueprints.create(await Hierarchy.getId('Wall'), 'Wall');
    await expect(Blueprints.names()).resolves.toEqual(['Gate', 'Wall']);

    // Changing the inner blueprint reaches its copy inside the outer one.
    await Hierarchy.select(handle);
    await Hierarchy.rename(handle, 'Lever');
    await Blueprints.changes.getByRole('button', { name: 'Apply Name to all copies' }).click();
    await expect.poll(() => countNamed('Lever')).toBe(2);
  });

  test('rename a blueprint, and leave the names of its copies alone', async () => {
    await Blueprints.chooseOnCard('Wall', 'rename');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Fence');
    await page.keyboard.press('Enter');

    await expect.poll(() => Blueprints.names()).toEqual(['Fence', 'Gate']);
    await expect.poll(() => countNamed('Wall')).toBe(1);
  });

  test('duplicate a blueprint, and delete the duplicate', async () => {
    await Blueprints.chooseOnCard('Gate', 'duplicate');
    await page.keyboard.press('Enter');
    await expect.poll(() => Blueprints.names()).toEqual(['Fence', 'Gate', 'Gate copy']);

    await Blueprints.chooseOnCard('Gate copy', 'delete');
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect.poll(() => Blueprints.names()).toEqual(['Fence', 'Gate']);
  });

  test('turn a copy into ordinary entities', async () => {
    await Hierarchy.select(await Hierarchy.getId('Gate'));
    await Blueprints.choose('Unlink from blueprint');

    await expect(Blueprints.details).toHaveCount(0);
  });

  test('take a picture of a black model that shows all of it, on the color of the card', async () => {
    await Hierarchy.addChild(ROOT, 'Coal');
    const coal = await Hierarchy.getId('Coal');
    await Inspector.setComponent(coal, 'core::Transform', {
      position: { x: 8, y: 1, z: 8 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      parent: ROOT,
    });
    await Inspector.setComponent(coal, 'core::MeshRenderer', {
      mesh: { $case: 'box', box: { uvs: [] } },
    });
    // Without light on it, which would make it gray.
    await Inspector.setComponent(coal, 'core::Material', {
      material: { $case: 'unlit', unlit: { diffuseColor: { r: 0, g: 0, b: 0, a: 1 } } },
    });
    await Blueprints.create(coal, 'Coal');

    const { black: share, corner } = await Blueprints.readPicture('Coal');
    expect(share).toBeGreaterThan(0.15);
    expect(share).toBeLessThan(0.9);
    [53, 66, 79].forEach((channel, i) => {
      expect(Math.abs(corner[i] - channel)).toBeLessThanOrEqual(3);
    });
  });

  test('keep the lock and the eye of a copy where they are on every row', async () => {
    const copy = await Hierarchy.getId('Coal');
    await Hierarchy.addChild(ROOT, 'Plain');
    const plain = await Hierarchy.getId('Plain');
    await Hierarchy.rename(copy, 'A name that is too long for its row');

    const [ofPlain, ofCopy] = [await readActions(plain), await readActions(copy)];
    expect(ofPlain).toHaveLength(2);
    expect(ofCopy).toEqual(ofPlain);
  });

  test('open a blueprint from an icon before the lock, beside the name in a narrow tree', async () => {
    const row = await hoverRow(await Hierarchy.getId('A name that is too long for its row'));
    const open = row.getByRole('button', { name: 'Open blueprint' });
    const lock = row.getByRole('button', { name: 'Lock item' });
    const [ofOpen, ofLock] = [(await open.boundingBox())!, (await lock.boundingBox())!];
    expect([ofOpen.width, ofOpen.height, ofOpen.y]).toEqual([
      ofLock.width,
      ofLock.height,
      ofLock.y,
    ]);
    expect(ofLock.x - ofOpen.x).toBe(24);

    // In a narrow tree the name gets shorter, and in one with no room for both it is the name that
    // stays.
    const tree = page.locator('.Hierarchy');
    const name = row.locator('.selectable-area > div').first();
    await tree.evaluate(element => (element.style.width = '180px'));
    const ofName = (await name.boundingBox())!;
    expect(ofName.width).toBeGreaterThanOrEqual(16);
    expect(ofName.x + ofName.width).toBeLessThan((await open.boundingBox())!.x);
    await tree.evaluate(element => (element.style.width = '144px'));
    await expect(open).toBeHidden();
    expect((await name.boundingBox())!.width).toBeGreaterThanOrEqual(24);
    await tree.evaluate(element => element.style.removeProperty('width'));

    await open.click();
    const tab = page.getByRole('tablist', { name: 'Open in the editor' }).getByRole('tab').last();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(tab).not.toHaveText('Scene');
  });

  test('paste in another tab, take it back, and paste in the tab it was copied in', async () => {
    const tabs = page.getByRole('tablist', { name: 'Open in the editor' }).getByRole('tab');
    await page.keyboard.press('ControlOrMeta+w');
    await expect(tabs).toHaveCount(1);
    const plain = await Hierarchy.getId('Plain');
    await Hierarchy.select(plain);
    await page.keyboard.press('ControlOrMeta+c');

    const copy = await Hierarchy.getId('A name that is too long for its row');
    await page.locator(Hierarchy.getItemAreaSelectorById(copy)).first().dblclick();
    await expect(tabs).toHaveCount(2);
    await page.keyboard.press('ControlOrMeta+v');
    const inTab = page.locator('.Hierarchy .Tree:visible');
    await expect(inTab.filter({ hasText: 'Plain' })).not.toHaveCount(0);
    await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
    await undo();
    await expect(inTab).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Close Coal', exact: true })).toBeVisible();

    await page.keyboard.press('ControlOrMeta+w');
    await expect(tabs).toHaveCount(1);
    await page.keyboard.press('ControlOrMeta+v');
    await expect.poll(() => countNamed('Plain_2')).toBe(1);
  });

  test('show none of it with the switch off', async () => {
    await page.goto(navUrl, { timeout: 90_000 });
    await App.waitUntilReady();

    await expect(page.locator(`.tab[data-test-id="${AssetsTab.Blueprints}"]`)).toHaveCount(0);
  });
});
