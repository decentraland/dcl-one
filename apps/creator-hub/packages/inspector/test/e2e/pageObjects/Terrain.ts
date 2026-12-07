import { type Page } from 'playwright';

import { actUntil } from '../utils/interactions';

declare const page: Page;

const TOOL_BUTTON = 'button.editor-tool[title="Terrain"]';

class TerrainPageObject {
  /** Open the terrain tool from the toolbar and wait for its panel. */
  async open() {
    await actUntil(
      () => page.locator(TOOL_BUTTON).click(),
      () =>
        page
          .getByRole('heading', { name: 'Terrain', exact: true })
          .waitFor({ state: 'visible', timeout: 3_000 }),
    );
  }

  /** Leave the tool with Esc and wait for its panel to go. */
  async close() {
    await page.keyboard.press('Escape');
    await page
      .getByRole('heading', { name: 'Terrain', exact: true })
      .waitFor({ state: 'detached' });
  }

  /** Make a terrain on the scene's parcels and wait until it is saved. */
  async create() {
    await page.getByRole('button', { name: 'Create terrain' }).click();
    await page.getByRole('button', { name: 'Remove terrain' }).waitFor({ state: 'visible' });
    await this.waitUntilSaved();
  }

  /**
   * Set the fill height with the slider's arrow keys (each step is 0.5 m), raise the whole
   * terrain to it and wait until it is saved.
   */
  async fill(steps: number) {
    const slider = page
      .locator('.Range.Field')
      .filter({ hasText: 'Height (m)' })
      .locator('input.RangeInput');
    await slider.focus();
    await page.keyboard.press('Home');
    for (let i = 0; i < steps; i++) await page.keyboard.press('ArrowRight');
    await page.getByRole('button', { name: 'Fill', exact: true }).click();
    await this.waitUntilSaved();
  }

  /** Remove the terrain and wait for the empty state. */
  async remove() {
    await page.getByRole('button', { name: 'Remove terrain' }).click();
    await page.getByRole('button', { name: 'Create terrain' }).waitFor({ state: 'visible' });
  }

  private async waitUntilSaved() {
    await page.getByText('Saving…').waitFor({ state: 'detached', timeout: 30_000 });
  }
}

export const Terrain = new TerrainPageObject();
