import { type Page } from 'playwright';

import { sleep } from '../utils/sleep';

declare const page: Page;

class TransformPageObject {
  /**
   * Returns a Playwright Locator for one axis input of the Position, Rotation or Scale block.
   * Uses text matching to find the block, then the axis field.
   */
  private getInput(block: 'Position' | 'Rotation', axis: 'X' | 'Y' | 'Z') {
    const transformBlock = page
      .locator('.Container.Transform .Block')
      .filter({ has: page.locator('.content > .Label', { hasText: new RegExp(`^${block}$`) }) });
    return transformBlock
      .locator('.Text.Field')
      .filter({
        has: page.locator('.LeftContent .InputLabel', { hasText: new RegExp(`^${axis}$`) }),
      })
      .locator('input');
  }

  /**
   * Gets the current value of a rotation axis input.
   */
  async getRotationValue(axis: 'X' | 'Y' | 'Z'): Promise<string> {
    return this.getInput('Rotation', axis).inputValue();
  }

  /**
   * Gets the current value of a position axis input.
   */
  async getPositionValue(axis: 'X' | 'Y' | 'Z'): Promise<string> {
    return this.getInput('Position', axis).inputValue();
  }

  /**
   * Sets a rotation axis value by clicking the input, selecting all, typing the value, then pressing Tab to blur.
   */
  async setRotationValue(axis: 'X' | 'Y' | 'Z', value: string) {
    const input = this.getInput('Rotation', axis);
    await input.click();
    await page.keyboard.press('ControlOrMeta+a');
    // Locator-scoped typing: focuses the field before each keystroke, so the
    // value can't be lost to a focus race on a slow runner. Still real per-char events.
    await input.pressSequentially(value);
    // Allow React to process the input state update before blur
    await sleep(100);
    await page.keyboard.press('Tab');
  }

  /**
   * Waits for the Transform Inspector panel to be visible.
   */
  async waitUntilVisible() {
    await page.waitForSelector('.Container.Transform', { timeout: 10_000 });
  }
}

export const Transform = new TransformPageObject();
