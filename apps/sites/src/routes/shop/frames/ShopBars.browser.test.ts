// @vitest-environment node
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "@/features/test-utils/browser/harness";

const page = browserPage("/src/routes/shop/frames/shopBars.browser.tsx", {
  aliases: true,
  // Inter, which Sites serves at /fonts: without it the tabs take the machine's own font, and the rows with it.
  publicDir: fileURLToPath(new URL("../../../../../../library/ui/apps/sites/assets/", import.meta.url)),
});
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
    [1440, "4", 1],
    [1440, "6", 1],
    [1280, "6", 2],
    [1200, "4", 1],
    [1100, "4", 2],
    [1024, "4", 2],
    [901, "4", 2],
    [768, "4", 3],
    [1100, "signed-out", 1],
    [1000, "signed-out", 2],
    [901, "signed-out", 2],
  ])("at %ipx, #%s: its tabs show whole and take a click, in a bar of %i row(s)", async (width, tabs, rows) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.load(`#${tabs}`);
    await page.until("document.querySelectorAll('[data-testid=subnav-tabs] a').length > 0 && document.fonts.status === 'loaded'");
    const bar = await page.evaluate<{ cut: string[]; hit: boolean; rows: number; under: boolean; search: number }>(`(() => {
      const root = document.querySelector("[data-testid=subnav-tabs]");
      const box = root.getBoundingClientRect();
      const cut = [...root.querySelectorAll("a")].filter((a) => { const r = a.getBoundingClientRect(); return r.left < box.left - 1 || r.right > box.right + 1; });
      const boxes = [root, ...document.querySelectorAll(".shop-search, .shop-subnav__credits")].map((el) => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      const last = [...root.querySelectorAll("a")].at(-1);
      const l = last.getBoundingClientRect();
      return {
        hit: last.contains(document.elementFromPoint((l.left + l.right) / 2, (l.top + l.bottom) / 2)),
        cut: cut.map((a) => a.textContent),
        // A row starts where a box is under every one above it.
        rows: boxes.filter((r, i) => boxes.slice(0, i).every((above) => r.top > above.bottom - 1)).length,
        under: box.top >= document.querySelector(".shop-search").getBoundingClientRect().bottom,
        search: document.querySelector(".shop-search").getBoundingClientRect().width,
      };
    })()`);
    expect(bar.cut).toEqual([]);
    expect(bar.hit).toBe(true);
    expect(bar.rows).toBe(rows);
    expect(bar.under).toBe(rows > 1);
    expect(bar.search).toBeGreaterThanOrEqual(240);
  }, 60_000);

  it.each([
    [1440, "4", 1],
    [1280, "6", 2],
    [1024, "4", 2],
    [901, "4", 2],
  ])("at %ipx, #%s: a bar of %i row(s) leaves the filters whole while the page scrolls", async (width, tabs, rows) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.load(`#${tabs}`);
    await page.until("document.querySelectorAll('[data-testid=subnav-tabs] a').length > 0 && document.fonts.status === 'loaded'");
    await page.evaluate("window.scrollTo(0, 1000)");
    await page.until("window.scrollY === 1000");
    const { bar, height, top, bottom, hit } = await page.evaluate<{ bar: number; height: number; top: number; bottom: number; hit: boolean }>(`(() => {
      const bar = document.querySelector(".cs__tools").getBoundingClientRect();
      const filters = document.querySelector("[data-testid=browse-sidebar]").getBoundingClientRect();
      const first = document.querySelector("[data-testid=browse-sidebar] button");
      const f = first.getBoundingClientRect();
      const hit = document.elementFromPoint((f.left + f.right) / 2, (f.top + f.bottom) / 2) === first;
      return { bar: bar.bottom, height: bar.height, top: filters.top, bottom: filters.bottom, hit };
    })()`);
    expect(height > 100).toBe(rows > 1);
    expect(hit).toBe(true);
    expect(top).toBeGreaterThanOrEqual(bar);
    expect(top - bar).toBeLessThanOrEqual(2);
    expect(bottom).toBeLessThanOrEqual(800);
  }, 60_000);

  it.each([
    [1440, 1],
    [1100, 2],
  ])("at %ipx, a bar of %i row(s) leaves the cart's summary whole while the page scrolls", async (width, rows) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.load("#cart");
    await page.until("document.querySelectorAll('[data-testid=subnav-tabs] a').length > 0 && document.fonts.status === 'loaded'");
    await page.evaluate("window.scrollTo(0, 1000)");
    await page.until("window.scrollY === 1000");
    const { bar, height, top, bottom } = await page.evaluate<{ bar: number; height: number; top: number; bottom: number }>(`(() => {
      const bar = document.querySelector(".cs__tools").getBoundingClientRect();
      const summary = document.querySelector(".shop-cart__side").getBoundingClientRect();
      return { bar: bar.bottom, height: bar.height, top: summary.top, bottom: summary.bottom };
    })()`);
    expect(height > 100).toBe(rows > 1);
    expect(top - bar).toBeGreaterThanOrEqual(16);
    expect(top - bar).toBeLessThanOrEqual(18);
    expect(bottom).toBeLessThanOrEqual(800 - 16);
    // Taller than the window, it scrolls on its own: its Checkout is reached with the page where it was.
    const reached = await page.evaluate<{ below: boolean; hit: boolean; page: number }>(`(() => {
      const summary = document.querySelector(".shop-cart__side");
      const checkout = summary.querySelector("button");
      const below = checkout.getBoundingClientRect().top > summary.getBoundingClientRect().bottom;
      summary.scrollTop = summary.scrollHeight;
      const c = checkout.getBoundingClientRect();
      return { below, hit: document.elementFromPoint((c.left + c.right) / 2, (c.top + c.bottom) / 2) === checkout, page: window.scrollY };
    })()`);
    expect(reached).toEqual({ below: true, hit: true, page: 1000 });
  }, 60_000);

  /** The cart page with nothing under its lines, and the page's foot, once the page is at its end. */
  async function cartFoot(hash: string, width: number, height: number) {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await page.load(hash);
    await page.until("document.querySelectorAll('[data-testid=subnav-tabs] a').length > 0 && document.fonts.status === 'loaded'");
    await page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)");
    await page.until("Math.abs(window.scrollY + window.innerHeight - document.documentElement.scrollHeight) <= 1");
    return page.evaluate<{ gap: number; foot: number; bar: number | null }>(`(() => {
      const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
      const foot = rect("footer");
      return { gap: foot.top - rect(".shop-cart__band").bottom, foot: foot.bottom, bar: rect(".shop-cart__side")?.top ?? null };
    })()`);
  }

  it.each(["#cart-foot", "#cart-empty-foot"])("%s: the page's foot starts where the cart ends, at the window's bottom when the cart is shorter", async (hash) => {
    expect((await cartFoot(hash, 1440, 900)).gap).toBe(0);
    const tall = await cartFoot(hash, 1440, 1800);
    expect(tall.gap).toBeGreaterThan(0);
    expect(tall.foot).toBe(1800);
  }, 60_000);

  it("on a phone: the cart's fixed summary leaves the end of the page's foot in sight, and an empty cart keeps no room for it", async () => {
    for (const hash of ["#cart-foot", "#cart-tall-foot"]) {
      const { gap, foot, bar } = await cartFoot(hash, 390, 844);
      expect(gap).toBe(0);
      // As much room as the summary takes, whatever it holds.
      expect(Math.abs(foot - bar!)).toBeLessThanOrEqual(1);
    }
    expect(await cartFoot("#cart-empty-foot", 390, 844)).toEqual({ gap: 0, foot: 844, bar: null });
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
