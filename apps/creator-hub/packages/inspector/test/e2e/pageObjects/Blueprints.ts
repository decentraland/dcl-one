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
