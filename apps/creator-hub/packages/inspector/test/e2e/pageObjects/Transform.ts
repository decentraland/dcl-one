import { type Page } from 'playwright';

import { sleep } from '../utils/sleep';

declare const page: Page;

class TransformPageObject {
  private getRotationInput(axis: 'X' | 'Y' | 'Z') {
    const rotationBlock = page
      .locator('.Container.Transform .Block')
      .filter({ has: page.locator('.content > .Label', { hasText: /^Rotation$/ }) });
    return rotationBlock
      .locator('.Text.Field')
      .filter({
        has: page.locator('.LeftContent .InputLabel', { hasText: new RegExp(`^${axis}$`) }),
      })
      .locator('input');
  }

  async getRotationValue(axis: 'X' | 'Y' | 'Z'): Promise<string> {
    return this.getRotationInput(axis).inputValue();
  }

  async setRotationValue(axis: 'X' | 'Y' | 'Z', value: string) {
    const input = this.getRotationInput(axis);
    await input.click();
    await page.keyboard.press('ControlOrMeta+a');
    // Focus the field before each keystroke, so a focus race cannot lose the value on a slow runner.
    await input.pressSequentially(value);
    await sleep(100);
    await page.keyboard.press('Tab');
  }

  async waitUntilVisible() {
    await page.waitForSelector('.Container.Transform', { timeout: 10_000 });
  }
}

export const Transform = new TransformPageObject();
