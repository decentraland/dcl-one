// A picture of each press, taken just before it, with the place that it lands on.
import type { Locator, Page } from "playwright-core";

export type Box = { x: number; y: number; width: number; height: number };
type Take = (box: Box) => Promise<unknown>;

/** What Playwright gives a press that names no limit of its own. */
const DEFAULT_MS = 30_000;
const takes = new WeakMap<Page, Take>();
const marked = new WeakSet<object>();

/** What shows of it in the window. */
export function within(box: Box | null, view: { width: number; height: number } | null): Box | undefined {
  if (!box || !view) return undefined;
  const x = Math.max(0, box.x), y = Math.max(0, box.y);
  const width = Math.min(view.width, box.x + box.width) - x, height = Math.min(view.height, box.y + box.height) - y;
  return width > 0 && height > 0 ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : undefined;
}

/** Where an element is in the window, brought into view first. */
export async function placeOf(target: Locator, timeout: number): Promise<Box | undefined> {
  await target.scrollIntoViewIfNeeded({ timeout });
  return within(await target.boundingBox({ timeout }), target.page().viewportSize());
}

/** Calls `take` before each press in this page. The press keeps its target and its time limit: waiting for the element
 * counts against that limit, and only the picture doesn't. A picture that fails never stops the press. */
export function onPresses(page: Page, take: Take): () => void {
  // A stand-in for a page, as the unit tests have, may press nothing.
  if (!page.locator) return () => {};
  takes.set(page, take);
  const proto = Object.getPrototypeOf(page.locator("html")) as Pick<Locator, "click">;
  if (!marked.has(proto)) {
    marked.add(proto);
    const click = proto.click;
    proto.click = async function (this: Locator, options) {
      const tell = takes.get(this.page());
      if (!tell || options?.trial || options?.force) return click.call(this, options);
      const from = Date.now(), limit = options?.timeout ?? DEFAULT_MS;
      // No limit at all stays so.
      const left = () => (limit === 0 ? 0 : Math.max(1, limit - (Date.now() - from)));
      await this.waitFor({ state: "visible", timeout: left() });
      while (limit !== 0 && Date.now() - from < limit - 200 && !(await this.isEnabled({ timeout: left() }))) await this.page().waitForTimeout(100);
      const rest = left();
      try {
        const box = await placeOf(this, 1_000);
        if (box) await tell(box);
      } catch {
        // The press itself says what is wrong with it.
      }
      return click.call(this, { ...options, timeout: rest });
    };
  }
  return () => void takes.delete(page);
}
