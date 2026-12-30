import { type Page } from 'playwright';

import { actUntil } from '../utils/interactions';

declare const page: Page;

const TOOL_BUTTON = 'button.editor-tool[title="Terrain"]';

const toolbar = () => page.getByRole('toolbar', { name: 'Terrain tools' });
const gallery = () => page.getByRole('dialog', { name: 'Start a terrain' });

class TerrainPageObject {
  /** Open the terrain tool from the toolbar and wait for its controls over the viewport. */
  async open() {
    await actUntil(
      () => page.locator(TOOL_BUTTON).click(),
      // A page still busy loading opens it late, and a second click would close it again.
      () => toolbar().or(gallery()).waitFor({ state: 'visible', timeout: 15_000 }),
    );
  }

  /** Leave the tool with Esc and wait for its controls to go. */
  async close() {
    await page.keyboard.press('Escape');
    await toolbar().or(gallery()).waitFor({ state: 'detached' });
  }

  /** Make a terrain from a starting picture in the gallery and wait until it is saved. */
  async create(preset = 'Flat') {
    await gallery().getByRole('button', { name: preset, exact: true }).click();
    await toolbar().waitFor({ state: 'visible' });
    await this.waitUntilSaved();
  }

  /** Pick one of the toolbar's tools: Sculpt, Paint, Scatter, Water or Generate. */
  async tool(name: string) {
    await toolbar().getByRole('button', { name, exact: true }).click();
    await toolbar()
      .getByRole('button', { name, exact: true, pressed: true })
      .waitFor({ state: 'visible' });
  }

  /** Open the current tool's "More settings" section, under its card. */
  async more() {
    const button = page.getByRole('button', { name: /^More settings/ });
    if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
    return page.getByRole('group', { name: 'More settings' });
  }

  /** The names of the water bodies the Water tool's settings list. */
  async waterBodies() {
    await this.tool('Water');
    const more = await this.more();
    return more
      .locator('button[aria-label^="Remove "]')
      .evaluateAll(buttons =>
        buttons.map(b => (b.getAttribute('aria-label') ?? '').replace(/^Remove /, '')),
      );
  }

  /**
   * Set the fill height with the slider's arrow keys (each step is 0.5 m), raise the whole
   * terrain to it and wait until it is saved.
   */
  async fill(steps: number) {
    await this.tool('Sculpt');
    const more = await this.more();
    const slider = more
      .locator('.Range.Field')
      .filter({ hasText: 'Height (m)' })
      .locator('input.RangeInput');
    await slider.focus();
    await page.keyboard.press('Home');
    for (let i = 0; i < steps; i++) await page.keyboard.press('ArrowRight');
    await more.getByRole('button', { name: 'Level all', exact: true }).click();
    await this.waitUntilSaved();
  }

  /** Remove the terrain and wait for the starting gallery. */
  async remove() {
    const settings = page.getByRole('button', { name: 'Terrain settings' });
    if ((await settings.getAttribute('aria-expanded')) !== 'true') await settings.click();
    await page.getByRole('button', { name: 'Remove terrain' }).click();
    await gallery().waitFor({ state: 'visible' });
  }

  /** The names of the Paint tool's layers. */
  async paintLayers() {
    await this.tool('Paint');
    return page
      .getByRole('radiogroup', { name: 'Paint layer' })
      .getByRole('radio')
      .evaluateAll(radios => radios.map(r => r.getAttribute('aria-label') ?? ''));
  }

  /** Add a snow or sand cover layer from the Add layer picker and wait until it is saved. */
  async addCoverLayer(name: 'Snow' | 'Sand') {
    await this.tool('Paint');
    await page.getByRole('button', { name: 'Add a layer' }).click();
    await page.getByRole('button', { name: `${name} cover`, exact: true }).click();
    await this.waitUntilSaved();
  }

  /** Export the heightmap from Generate's settings; resolves to the note about it. */
  async exportHeightmap() {
    await this.tool('Generate');
    const more = await this.more();
    await more.getByRole('button', { name: 'Export 16-bit PNG' }).click();
    const note = page.getByText(/^Exported heightmap\.png/);
    await note.waitFor({ state: 'visible' });
    return note.textContent();
  }

  /** Switch one of the View options, e.g. "Slope colours". */
  async toggleView(label: string) {
    const view = toolbar().getByRole('button', { name: 'View', exact: true });
    if ((await view.getAttribute('aria-expanded')) !== 'true') await view.click();
    await page.getByRole('dialog', { name: 'View' }).getByLabel(label).click();
  }

  /** Switch Scatter to Grass and list the layers grass may grow on. */
  async grassLayers() {
    await this.tool('Scatter');
    await page.getByRole('radio', { name: 'Grass', exact: true }).click();
    return page
      .getByRole('group', { name: 'Grows on' })
      .getByRole('button')
      .evaluateAll(buttons => buttons.map(b => b.getAttribute('aria-label') ?? ''));
  }

  private async waitUntilSaved() {
    // The tool's card is busy while a save runs; its "Saving…" shows only for a slow one.
    await page.locator('section[aria-busy="true"]').waitFor({ state: 'detached', timeout: 30_000 });
  }
}

export const Terrain = new TerrainPageObject();
