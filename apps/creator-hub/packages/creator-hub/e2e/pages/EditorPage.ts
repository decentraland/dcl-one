import { expect } from '@playwright/test';
import type { Page } from 'playwright';

const SCENE_READY_TIMEOUT = 300_000;
const PUBLISH_PREPARE_TIMEOUT = 300_000;
const IMPORT_TIMEOUT = 120_000;

export class EditorPage {
  constructor(private readonly page: Page) {}

  async waitReady() {
    await expect(this.page.locator('[data-testid="editor-page"]')).toBeVisible({
      timeout: SCENE_READY_TIMEOUT,
    });
    await expect(this.page.locator('[data-testid="editor-page-iframe"]')).toBeVisible();
    await expect(this.page.locator('[data-testid="install-backdrop"]:visible')).toHaveCount(0, {
      timeout: SCENE_READY_TIMEOUT,
    });
  }

  async importGlb(filePath: string) {
    const inspector = this.page.frameLocator('[data-testid="editor-page-iframe"]');
    const fileInput = inspector.locator('.ImportAsset input[type="file"]').first();
    await fileInput.waitFor({ state: 'attached', timeout: IMPORT_TIMEOUT });
    await fileInput.setInputFiles(filePath);
    await inspector
      .locator('.ImportAssetModal')
      .getByRole('button', { name: /^IMPORT/ })
      .click({ timeout: IMPORT_TIMEOUT });
  }

  async openPublish() {
    await this.page.locator('[data-testid="editor-page-publish-button"]').click();
    await expect(this.page.locator('[data-testid="publish-modal-initial-options"]')).toBeVisible({
      timeout: PUBLISH_PREPARE_TIMEOUT,
    });
  }
}
