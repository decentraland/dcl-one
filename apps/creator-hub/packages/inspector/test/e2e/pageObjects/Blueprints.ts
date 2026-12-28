import { type Page } from 'playwright';

import { AssetsTab } from '../../../src/redux/ui/types';
import { dragAndDrop } from '../utils/drag-and-drop';
import { Assets } from './Assets';
import { Hierarchy } from './Hierarchy';

declare const page: Page;

class BlueprintsPageObject {
  /** The part of the entity header about the copy that the selected entity is in. */
  get details() {
    return page.getByRole('region', { name: 'Blueprint' });
  }

  get changes() {
    return this.details.getByRole('listitem');
  }

  async create(entityId: number, name: string) {
    await Hierarchy.openContextMenuItem(entityId, 'create-blueprint', 'make a blueprint of');
    const dialog = page.getByRole('dialog', { name: 'Create blueprint' });
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByRole('button', { name: 'Create' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
  }

  /** Picks an item of the menu of the copy that is selected. */
  async choose(item: string) {
    await this.details.getByRole('button', { name: 'More options' }).click();
    await page.getByText(item, { exact: true }).click();
  }

  /** Picks an item of the menu of a blueprint's card. */
  async chooseOnCard(name: string, itemId: string) {
    await Assets.selectTab(AssetsTab.Blueprints);
    await page
      .locator('.Assets [data-test-id="blueprint-tile"]')
      .filter({ has: page.getByText(name, { exact: true }) })
      .click({ button: 'right' });
    await page.locator(`.contexify_item[itemid="${itemId}"]`).click();
  }

  /** The picture on a blueprint's card: how many of its pixels are nearly black, and a corner. */
  async readPicture(name: string) {
    await Assets.selectTab(AssetsTab.Blueprints);
    const picture = page
      .locator('.Assets [data-test-id="blueprint-tile"]')
      .filter({ has: page.getByText(name, { exact: true }) })
      .locator('img');
    return picture.evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let black = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.max(data[i], data[i + 1], data[i + 2]) < 50) black++;
      }
      return { black: black / (data.length / 4), corner: [...data.slice(0, 3)] };
    });
  }

  async names() {
    await Assets.selectTab(AssetsTab.Blueprints);
    return page.locator('.Assets [data-test-id="blueprint-name"]').allTextContents();
  }

  /** Drags the first blueprint into the scene. */
  async place() {
    await Assets.selectTab(AssetsTab.Blueprints);
    await dragAndDrop('.Assets [data-test-id="blueprint-tile"]', '.Renderer canvas');
  }
}

export const Blueprints = new BlueprintsPageObject();
