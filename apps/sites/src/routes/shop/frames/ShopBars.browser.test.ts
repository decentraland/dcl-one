// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "@/features/test-utils/browser/harness";

const page = browserPage("/src/routes/shop/frames/shopBars.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);
afterEach(async () => {
  await page.send("Emulation.clearDeviceMetricsOverride");
  expect(page.runtimeErrors).toEqual([]);
});

type Bar = { transform: string; blur: string };

async function bars(width: number): Promise<{ top: Bar; tools: Bar }> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.send("Page.bringToFront");
  await page.until("!!document.querySelector('[data-section-subnav]')");
  return page.evaluate(`(() => {
    const bar = (el, blurred) => ({ transform: getComputedStyle(el).transform, blur: getComputedStyle(blurred, "::before").backdropFilter });
    return {
      top: bar(document.querySelector("[data-site-layout-navigation]"), document.querySelector("[data-site-layout] header")),
      tools: bar(document.querySelector(".cs__tools"), document.querySelector("[data-section-subnav]")),
    };
  })()`);
}

describe("the Shop's pinned bars", () => {
  it.each([320, 390, 430, 991, 992])("keeps the Sites gutters in the Shop header at %ipx", async (width) => {
    await bars(width);
    const { left, right, gutter } = await page.evaluate<{ left: string; right: string; gutter: string }>(`(() => {
      const nav = getComputedStyle(document.querySelector("[data-site-layout-navigation] header nav"));
      const layout = getComputedStyle(document.querySelector("[data-site-layout]"));
      return { left: nav.paddingLeft, right: nav.paddingRight, gutter: layout.getPropertyValue("--site-nav-pad").trim() };
    })()`);
    expect([left, right]).toEqual([gutter, gutter]);
  }, 30_000);

  it.each([
    [1440, 4, 1],
    [1440, 6, 1],
    [1280, 6, 2],
    [1200, 4, 1],
    [1100, 4, 2],
    [1024, 4, 2],
    [901, 4, 2],
    [768, 4, 3],
  ])("at %ipx, %i tabs show whole, in a bar of %i row(s)", async (width, tabs, rows) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.load(`#${tabs}`);
    await page.until("document.querySelectorAll('[data-testid=subnav-tabs] a').length > 0 && document.fonts.status === 'loaded'");
    const bar = await page.evaluate<{ cut: string[]; rows: number; under: boolean; search: number }>(`(() => {
      const root = document.querySelector("[data-testid=subnav-tabs]");
      const box = root.getBoundingClientRect();
      const cut = [...root.querySelectorAll("a")].filter((a) => { const r = a.getBoundingClientRect(); return r.left < box.left - 1 || r.right > box.right + 1; });
      const middle = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2 / 8); };
      return {
        cut: cut.map((a) => a.textContent),
        rows: new Set([root, ".shop-search", ".shop-subnav__credits"].map((s) => (typeof s === "string" ? middle(s) : Math.round((box.top + box.bottom) / 2 / 8)))).size,
        under: box.top >= document.querySelector(".shop-search").getBoundingClientRect().bottom,
        search: document.querySelector(".shop-search").getBoundingClientRect().width,
      };
    })()`);
    expect(bar.cut).toEqual([]);
    expect(bar.rows).toBe(rows);
    expect(bar.under).toBe(rows > 1);
    expect(bar.search).toBeGreaterThanOrEqual(240);
  }, 60_000);

  it("on a desktop: each on its own layer, so a blurred bar can't drop out for a frame while the page scrolls, blur kept", async () => {
    const { top, tools } = await bars(1440);
    for (const bar of [top, tools]) {
      expect(bar.transform).not.toBe("none");
      expect(bar.blur).not.toBe("none");
    }
  }, 60_000);

  it("on a phone: no transform, so the top bar never becomes the containing block of the menu's fixed drawer", async () => {
    const { top, tools } = await bars(390);
    expect(top.transform).toBe("none");
    expect(tools.transform).toBe("none");
  }, 60_000);
});
