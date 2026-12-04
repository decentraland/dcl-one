// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../test-utils/browser/harness";

const page = browserPage("/src/features/events/rail.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);

type Arrow = { width: number; height: number; display: string; onTop: boolean } | null;

const arrow = (name: string) =>
  page.evaluate<Arrow>(`(() => {
    const button = [...document.querySelectorAll("button[aria-label]")].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(name)});
    if (!button) return null;
    const box = button.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return { width: box.width, height: box.height, display: getComputedStyle(button.parentElement).display, onTop: button === hit || button.contains(hit) };
  })()`);

const scrollLeft = () => page.evaluate<number>(`document.querySelector("[data-card]").parentElement.scrollLeft`);
const overflow = () => page.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);

describe.each([
  [390, 40, "rgba(255, 255, 255, 0.1)"],
  [1440, 28, "rgba(255, 255, 255, 0.2)"],
])("an Events rail at %i px", (width, size, hovered) => {
  beforeAll(async () => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: false });
    await page.load();
    await page.until(`document.querySelector('[aria-label="Show next live scenes"]')`);
  }, 30_000);

  it(`shows a ${size}px next arrow over the cards, on top of them, with no page overflow`, async () => {
    const next = await arrow("Show next live scenes");
    expect(next).toEqual({ width: size, height: size, display: "flex", onTop: true });
    expect(await arrow("Show previous live scenes")).toBeNull();
    expect(await overflow()).toBe(0);
    // Touch keeps scrolling the track, and the dots stay under it.
    expect(await page.evaluate<string>(`getComputedStyle(document.querySelector("[data-card]").parentElement).overflowX`)).toBe("auto");
    expect(await page.evaluate<number>(`document.querySelectorAll('[aria-label^="Page "]').length`)).toBe(4);
  });

  it("takes the hover background only from 768px up", async () => {
    const point = await page.center('[aria-label="Show next live scenes"]');
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await page.until(`getComputedStyle(document.querySelector('[aria-label="Show next live scenes"]')).backgroundColor === ${JSON.stringify(hovered)}`);
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  });

  it("pages forward with the next arrow and back with the previous one", async () => {
    await page.press(await page.center('[aria-label="Show next live scenes"]'));
    await page.until(`document.querySelector("[data-card]").parentElement.scrollLeft > 0`);
    await page.until(`document.querySelector('[aria-label="Show previous live scenes"]')`);
    const trackWidth = await page.evaluate<number>(`document.querySelector("[data-card]").parentElement.clientWidth`);
    await page.until(`Math.abs(document.querySelector("[data-card]").parentElement.scrollLeft - ${trackWidth}) < 2`);
    expect(Math.round(await scrollLeft())).toBe(Math.round(trackWidth));
    await page.until(`document.querySelector('[aria-label="Page 2 of 4"]').getAttribute("aria-current") === "true"`);
    const previous = await arrow("Show previous live scenes");
    expect(previous).toEqual({ width: size, height: size, display: "flex", onTop: true });
    await page.press(await page.center('[aria-label="Show previous live scenes"]'));
    await page.until(`document.querySelector("[data-card]").parentElement.scrollLeft < 2`);
    expect(await scrollLeft()).toBeLessThan(2);
    expect(await overflow()).toBe(0);
  }, 30_000);
});
