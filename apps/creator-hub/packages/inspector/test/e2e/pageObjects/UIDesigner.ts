import { type Page } from 'playwright';
import { actUntil, openThenSelect, revealThenClick } from '../utils/interactions';

declare const page: Page;

const RAIL = '.ui-designer-left-rail';
const TREE = '.ui-designer-nodetree';
const ROOT_ROW = '.ui-designer-code-root-row';
const MOBILE_HUD_ROW = '.ui-designer-mobile-hud-row';
const MOBILE_HUD_PANEL = '.ui-designer-mobile-hud-panel';
const HUD_GUIDE = '.ui-designer-hud-guide';

const exactly = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

class UIDesignerPageObject {
  readonly railSelector = RAIL;
  readonly treeSelector = TREE;
  readonly rootRowSelector = ROOT_ROW;
  readonly mobileHudRowSelector = MOBILE_HUD_ROW;
  readonly mobileHudPanelSelector = MOBILE_HUD_PANEL;
  readonly hudGuideSelector = HUD_GUIDE;
  readonly emptyStateSelector = '.ui-designer-canvas-empty .ui-designer-empty-state';

  async open() {
    const tab = page.locator('[role="tab"]', { hasText: '2D' }).first();
    await actUntil(
      () => tab.click(),
      () => page.locator(RAIL).waitFor({ state: 'attached', timeout: 3_000 }),
    );
  }

  async close() {
    const tab = page.locator('[role="tab"]', { hasText: '3D' }).first();
    await actUntil(
      () => tab.click(),
      () => page.locator(RAIL).waitFor({ state: 'detached', timeout: 3_000 }),
    );
  }

  nodeRowSelector(label: string) {
    return `${TREE} .Tree[data-test-label="${label}"] > .item`;
  }

  rootRow(name: string) {
    return page
      .locator(ROOT_ROW)
      .filter({ has: page.locator('.ui-designer-code-root-name', { hasText: exactly(name) }) });
  }

  pickerRow(widget: string) {
    return page.locator('.ui-designer-widget-picker-row').filter({ hasText: exactly(widget) });
  }

  async nodeLabels() {
    return page
      .locator(`${TREE} .Tree[data-test-label]`)
      .evaluateAll(els => els.map(el => el.getAttribute('data-test-label') ?? ''));
  }

  async rootNames() {
    return page
      .locator(`${RAIL} .ui-designer-code-root-name`)
      .evaluateAll(els => els.map(el => el.textContent ?? ''));
  }

  async isSectionVisible(title: 'GUIs' | 'Nodes') {
    return (await page.locator(`${RAIL} .ui-designer-rail-header`, { hasText: title }).count()) > 0;
  }

  async search(term: string) {
    const input = page.locator(`${RAIL} input`).first();
    await actUntil(
      () => input.click(),
      () =>
        page.waitForFunction(() => document.activeElement instanceof HTMLInputElement, undefined, {
          timeout: 2_000,
        }),
    );
    await input.press('ControlOrMeta+a');
    await page.keyboard.type(term);
  }

  async clearSearch() {
    await page.locator(`${RAIL} .ClearSearch`).click();
  }

  async createRoot() {
    await page.locator(`${RAIL} [aria-label="New GUI"]`).click();
  }

  async createRootFromEmptyState() {
    const button = page.locator(`${this.emptyStateSelector} button`);
    await actUntil(
      () => button.click(),
      () => page.locator(this.emptyStateSelector).waitFor({ state: 'detached', timeout: 3_000 }),
    );
  }

  async removeRoot(name: string) {
    const row = this.rootRow(name);
    await revealThenClick(row, row.locator(`[aria-label="Delete ${name}"]`), () =>
      row.waitFor({ state: 'detached', timeout: 3_000 }),
    );
  }

  async addWidget(widget: 'Container' | 'Image' | 'Label' | 'Button' | 'Input' | 'Dropdown') {
    const before = (await this.nodeLabels()).length;
    const trigger = page.locator(`${RAIL} [aria-label="Add widget"]`);
    const row = this.pickerRow(widget);
    await openThenSelect(
      trigger,
      row,
      () =>
        page.waitForFunction(
          ([selector, count]) =>
            document.querySelectorAll(selector as string).length > (count as number),
          [`${TREE} .Tree[data-test-label]`, before] as const,
          { timeout: 5_000 },
        ),
      { opened: () => row.waitFor({ state: 'visible', timeout: 3_000 }) },
    );
  }

  async selectNode(label: string) {
    await page.locator(`${this.nodeRowSelector(label)} .selectable-area`).click();
  }

  async toggleHidden(label: string) {
    const rowSelector = this.nodeRowSelector(label);
    const before = await this.isNodeHidden(label);
    const row = page.locator(rowSelector);
    const button = page.locator(
      `${rowSelector} [aria-label="Hide node"], ${rowSelector} [aria-label="Show node"]`,
    );
    await revealThenClick(row, button, () =>
      page.waitForFunction(
        ([selector, was]) =>
          document.querySelectorAll(`${selector as string} .action-area.is-hidden`).length > 0 !==
          (was as boolean),
        [rowSelector, before] as const,
        { timeout: 3_000 },
      ),
    );
  }

  async isNodeHidden(label: string) {
    return (
      (await page.locator(`${this.nodeRowSelector(label)} .action-area.is-hidden`).count()) > 0
    );
  }

  async contextMenuItems(label: string) {
    const trigger = page.locator(`${this.nodeRowSelector(label)} .selectable-area`);
    await actUntil(
      async () => {
        await page.keyboard.press('Escape').catch(() => {});
        await trigger.click({ button: 'right' });
      },
      () => page.locator('role=menuitem').first().waitFor({ state: 'visible', timeout: 2_000 }),
      { retries: 4 },
    );
    const items = await page.locator('role=menuitem').allTextContents();
    await page.keyboard.press('Escape');
    return items.map(t => t.trim());
  }

  async isMobileHudRowVisible() {
    return (await page.locator(`${RAIL} ${MOBILE_HUD_ROW}`).count()) > 0;
  }

  async selectRoot(name: string) {
    await this.rootRow(name).click();
  }

  async isRootActive(name: string) {
    return (await this.rootRow(name).evaluate(el => el.classList.contains('is-active'))) === true;
  }

  async selectMobileHud() {
    await page.locator(`${RAIL} ${MOBILE_HUD_ROW}`).click();
    await page.locator(MOBILE_HUD_PANEL).waitFor({ state: 'attached', timeout: 10_000 });
  }

  async isMobileHudPanelVisible() {
    return (await page.locator(MOBILE_HUD_PANEL).count()) > 0;
  }

  async activeRootCount() {
    return page.locator(`${RAIL} ${ROOT_ROW}.is-active`).count();
  }

  async enabledPaletteCount() {
    return page.locator('.ui-designer-palette-card:not(.disabled)').count();
  }

  async toggleHudGlobal(label: 'Hide Joystick' | 'Hide Crosshair' | 'Hide Input Actions') {
    await page.locator(`${MOBILE_HUD_PANEL} [aria-label="${label}"]`).click();
  }

  async isHudGlobalChecked(label: 'Hide Joystick' | 'Hide Crosshair' | 'Hide Input Actions') {
    return page.locator(`${MOBILE_HUD_PANEL} [aria-label="${label}"]`).isChecked();
  }

  async setMainAction(action: string) {
    await page.locator(`${MOBILE_HUD_PANEL} [aria-label="Set ${action} as Main"]`).click();
  }

  async mainAction() {
    const rows = page.locator(
      `${MOBILE_HUD_PANEL} .ui-designer-mobile-hud-action[data-main="true"]`,
    );
    return (await rows.count()) > 0 ? rows.first().getAttribute('data-action') : null;
  }

  async toggleActionHidden(action: string) {
    await page
      .locator(`${MOBILE_HUD_PANEL} .ui-designer-mobile-hud-action[data-action="${action}"]`)
      .locator(`[aria-label="Hide ${action}"], [aria-label="Show ${action}"]`)
      .click();
  }

  async canvasMainAction() {
    const main = page.locator('.ui-designer-mobile-hud-guide[data-main="true"][data-action]');
    return (await main.count()) > 0 ? main.first().getAttribute('data-action') : null;
  }

  async hudGuideKinds() {
    return page
      .locator(`${HUD_GUIDE}[data-kind]`)
      .evaluateAll(els => els.map(el => el.getAttribute('data-kind') ?? ''));
  }

  async isDeviceToggleHidden() {
    const desktop = await page.locator('[aria-label="Desktop preview"]').count();
    const mobile = await page.locator('[aria-label="Mobile preview"]').count();
    return desktop === 0 && mobile === 0;
  }

  async renameNode(label: string, next: string) {
    const trigger = page.locator(`${this.nodeRowSelector(label)} .selectable-area`);
    const rename = page.locator('role=menuitem[name="Rename"]');
    const input = page.locator(`${TREE} input`).first();
    await openThenSelect(
      trigger,
      rename,
      () => input.waitFor({ state: 'visible', timeout: 3_000 }),
      {
        triggerButton: 'right',
        opened: () => rename.waitFor({ state: 'visible', timeout: 2_000 }),
        reset: () => page.keyboard.press('Escape').catch(() => {}),
        retries: 4,
      },
    );
    await page.waitForFunction(
      () => document.activeElement instanceof HTMLInputElement,
      undefined,
      {
        timeout: 5_000,
      },
    );
    await input.press('ControlOrMeta+a');
    await page.keyboard.type(next);
    await page.keyboard.press('Enter');
    await page.locator(this.nodeRowSelector(next)).waitFor({ state: 'attached', timeout: 10_000 });
  }
}

export const UIDesigner = new UIDesignerPageObject();
