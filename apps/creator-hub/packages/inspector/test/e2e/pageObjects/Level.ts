import { type Page } from 'playwright';

import { actUntil } from '../utils/interactions';

declare const page: Page;

type Point = { x: number; y: number };

const TOOL_BUTTON = 'button.editor-tool[title="Level editor"]';

const panel = () => page.getByRole('region', { name: 'Level editor' });
const toolbar = () => page.getByRole('toolbar', { name: 'Level editor tools', exact: true });
const more = () => page.getByRole('toolbar', { name: 'More level editor tools' });

class LevelPageObject {
  /** Open the level editor from the toolbar and wait for its controls over the viewport. */
  async open() {
    await actUntil(
      () => page.locator(TOOL_BUTTON).click(),
      () => toolbar().waitFor({ state: 'visible', timeout: 3_000 }),
    );
  }

  async close() {
    await panel().getByRole('button', { name: 'Close the level editor' }).click();
    await toolbar().waitFor({ state: 'detached' });
  }

  /** Pick one of the tools, opening More tools for one that is there. */
  async tool(name: string) {
    const always = (await toolbar().getByRole('button', { name, exact: true }).count()) > 0;
    if (!always && !(await more().isVisible())) await this.button('More tools').click();
    const bar = always ? toolbar() : more();
    await bar.getByRole('button', { name, exact: true }).click();
    await bar.getByRole('button', { name, exact: true, pressed: true }).waitFor();
  }

  /** A point of the viewport, as fractions of its width and height. */
  async at(x: number, y: number): Promise<Point> {
    const box = await page.locator('canvas').first().boundingBox();
    if (!box) throw new Error('The viewport is not visible');
    return { x: box.x + box.width * x, y: box.y + box.height * y };
  }

  /** Drag a shape's footprint, raise it by a number of pixels and click to save it. */
  async draw(
    shape: 'Box' | 'Ramp' | 'Stairs' | 'Cylinder' | 'Arch',
    from: Point,
    to: Point,
    rise: number,
  ) {
    await this.tool(shape);
    await this.drag(from, to);
    await page.mouse.move(to.x, to.y - rise, { steps: 10 });
    await page.mouse.down();
    await page.mouse.up();
    await this.button('Duplicate').waitFor({ state: 'visible' });
  }

  async drag(from: Point, to: Point) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 15 });
    await page.mouse.up();
  }

  /** Click a point of the viewport, with Shift to add to what is picked. */
  async pick(at: Point, shift = false) {
    if (shift) await page.keyboard.down('Shift');
    await page.mouse.move(at.x, at.y, { steps: 3 });
    await page.mouse.down();
    await page.mouse.up();
    if (shift) await page.keyboard.up('Shift');
  }

  button(name: string | RegExp) {
    return panel().getByRole('button', { name, exact: true });
  }

  /** How much of one of the budget's counts the scene uses. */
  async count(name: string) {
    const gauge = this.button(/^Scene budget/);
    if ((await gauge.getAttribute('aria-expanded')) !== 'true') await gauge.click();
    const row = panel().locator('dl > div').filter({ hasText: name });
    return Number((await row.locator('dd').innerText()).split('/')[0].replace(/\D/g, ''));
  }
}

export const Level = new LevelPageObject();
