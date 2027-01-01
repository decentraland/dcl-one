// @vitest-environment node
// The Credits page's skeletons and the pack cards that replace them, measured in Chrome or Chromium: jsdom lays nothing
// out, applies no media query and runs no transition.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/shop/credits/packGrid.browser.tsx", {
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "react-router", "@tanstack/react-query", "viem", "zod", "@dcl/schemas"],
});
beforeAll(page.open, 120_000);
afterAll(page.close);

async function open(width: number, { touch = false, reduced = false, hash = "" } = {}) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setTouchEmulationEnabled", touch ? { enabled: true, maxTouchPoints: 1 } : { enabled: false });
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" }] });
  await page.load(hash || `#${width}`);
  await page.until("document.querySelector('.shop-credits__place') !== null");
}
/** Each element's box on the page and its corner radius. */
const boxes = (selector: string) =>
  page.evaluate<unknown[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => {
    const r = e.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, radius: getComputedStyle(e).borderRadius };
  })`);
const opacity = (selector: string) => page.evaluate<number>(`Number(getComputedStyle(document.querySelector(${JSON.stringify(selector)})).opacity)`);
const wait = (ms: number) => page.evaluate(`new Promise((done) => setTimeout(done, ${ms}))`);
const arrive = () => page.evaluate("(window.arrive(), new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))");
const WAIT = ".shop-credits__wait";
const PACK = ".shop-credits__pack";

describe("the packs' skeletons", () => {
  it.each([
    [1920, false],
    [1440, false],
    [1101, false],
    [1024, false],
    [768, false],
    [1024, true],
    [767, false],
    [390, true],
    [357, true],
    [356, true],
    [320, true],
  ])("are the cards' own boxes at %ipx, touch %s", async (width, touch) => {
    await open(width, { touch });
    const held = await boxes(".shop-credits__skeleton");
    expect(held).toHaveLength(4);
    await arrive();
    expect(held).toEqual(await boxes(`${PACK} > *`));
  }, 30_000);

  it("fade in after a moment, and out under the cards", async () => {
    await open(1440);
    await wait(500);
    expect(await opacity(WAIT)).toBe(1);
    await arrive();
    const [leaving, coming] = [await opacity(WAIT), await opacity(PACK)];
    expect(leaving).toBeGreaterThan(0);
    expect(coming).toBeLessThan(1);
    await wait(500);
    expect([await opacity(WAIT), await opacity(PACK)]).toEqual([0, 1]);
  }, 30_000);

  it("don't fade with reduced motion", async () => {
    await open(1440, { reduced: true });
    await wait(400);
    expect(await opacity(WAIT)).toBe(1);
    await arrive();
    expect([await opacity(WAIT), await opacity(PACK)]).toEqual([0, 1]);
  }, 30_000);

  it("never show for packs that are already here", async () => {
    await open(1440, { hash: "#ready" });
    expect(await boxes(WAIT)).toEqual([]);
    expect(await opacity(PACK)).toBe(1);
  }, 30_000);

  it("show again when the packs load again", async () => {
    await open(1440, { hash: "#ready" });
    await page.evaluate("window.reload()");
    await wait(500);
    expect(await boxes(".shop-credits__skeleton")).toHaveLength(4);
    expect(await opacity(WAIT)).toBe(1);
  }, 30_000);
});
