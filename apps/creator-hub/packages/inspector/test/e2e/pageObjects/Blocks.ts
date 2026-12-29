import { type Page } from 'playwright';

import { actUntil } from '../utils/interactions';

declare const page: Page;

type Point = { x: number; y: number };

const TOOL_BUTTON = 'button.editor-tool[title="Blocks"]';

const panel = () => page.getByRole('region', { name: 'Blocks', exact: true });
const toolbar = () => page.getByRole('toolbar', { name: 'Blocks tools', exact: true });

/** The strip's tool each way of drawing or editing belongs to. */
const TOOLS = {
  Draw: ['Box', 'Ramp', 'Stairs', 'Cylinder', 'Arch', 'Railing', 'Trim'],
  Shape: ['Push / pull', 'Extrude', 'Inset', 'Edges', 'Corners', 'Loop cut', 'Bevel'],
  Copy: ['Repeat', 'Mirror'],
};

class BlocksPageObject {
  /** Open Blocks from the toolbar and wait for its controls over the viewport. */
  async open() {
    await actUntil(
      () => page.locator(TOOL_BUTTON).click(),
      // A page still busy loading opens it late, and a second click would close it again.
      () => toolbar().waitFor({ state: 'visible', timeout: 15_000 }),
    );
  }

  async close() {
    await panel().getByRole('button', { name: 'Close Blocks' }).click();
    await toolbar().waitFor({ state: 'detached' });
  }

  /** Pick a tool of the strip, or a way to work in one, with its tool. */
  async tool(name: string) {
    const [group] = Object.entries(TOOLS).find(([, modes]) => modes.includes(name)) ?? [name];
    await toolbar().getByRole('button', { name: group, exact: true }).click();
    await toolbar().getByRole('button', { name: group, exact: true, pressed: true }).waitFor();
    if (group === name) return;
    await panel().getByRole('radio', { name, exact: true }).click();
    await panel().getByRole('radio', { name, exact: true, checked: true }).waitFor();
    // Off the tile: its help picture shrinks the card in a short window, and the card would
    // grow back under the next click.
    await panel().getByRole('heading', { name: group, exact: true }).hover();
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
    await page.mouse.move(to.x, to.y - rise, { steps: 4 });
    await page.mouse.down();
    await page.mouse.up();
    await this.button('Duplicate').waitFor({ state: 'visible' });
  }

  async drag(from: Point, to: Point) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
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

  /** One of a few choices in the open card. */
  async choose(name: string) {
    await panel().getByRole('radio', { name, exact: true }).click();
  }

  /** How much of one of the budget's counts the scene uses, from the list the gauge opens. */
  async count(name: string) {
    const gauge = this.button(/^Scene budget/);
    // Not a mouse click: that waits for several frames, which CI draws without a GPU, and the
    // specs read these counts dozens of times.
    await gauge.dispatchEvent('click');
    const row = panel()
      .locator('dl > div')
      .filter({ has: page.locator('dt', { hasText: new RegExp(`^${name}`) }) });
    const text = await row.locator('dd').innerText();
    await gauge.dispatchEvent('click');
    return Number(text.split('/')[0].replace(/\D/g, ''));
  }
}

export const Blocks = new BlocksPageObject();
