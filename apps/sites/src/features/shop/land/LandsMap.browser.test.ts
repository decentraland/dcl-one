// @vitest-environment node
// LAND's map when it can't be read, in Chromium: the bar of its filters lies over the map, and must not lie over the
// notice that takes the map's place. jsdom lays nothing out, so only a real browser shows it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/shop/land/landsMap.browser.tsx", {
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "react-router", "@tanstack/react-query", "viem", "zod"],
});
beforeAll(page.open, 120_000);
afterAll(page.close);

/** What a press in the middle of each part of the notice, and of the bar, would reach: itself, or what covers it. */
async function reached(width: number): Promise<Record<string, boolean>> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until(`document.fonts.status === "loaded" && /could not be loaded/.test(document.querySelector('.shop-lb-map [role="alert"], .shop-lb-map [data-tone]')?.textContent ?? "") && !!document.querySelector('[role="radiogroup"][aria-label="View"]')`);
  return page.evaluate<Record<string, boolean>>(`(() => {
    const map = document.querySelector(".shop-lb-map");
    const button = (name) => [...map.querySelectorAll("button")].find((b) => b.textContent.trim() === name);
    const parts = {
      message: [...map.querySelectorAll("p")].find((p) => /could not be loaded/.test(p.textContent)),
      again: button("Try again"),
      list: button("Show the list instead"),
      filter: map.querySelector('.shop-lb-maptop__filters > *'),
      view: map.querySelector('[role="radiogroup"]'),
    };
    return Object.fromEntries(Object.entries(parts).map(([name, part]) => {
      const box = part.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return [name, part.contains(hit) && box.left >= 0 && box.right <= innerWidth];
    }));
  })()`);
}

describe("when the LAND map can't be read", () => {
  it.each([1280, 390])("should leave its notice, its buttons and the map's bar all in reach at %ipx wide", async (width) => {
    expect(await reached(width)).toEqual({ message: true, again: true, list: true, filter: true, view: true });
  }, 90_000);
});
