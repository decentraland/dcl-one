// @vitest-environment node
// The item page's activity block (Figma pdp-activity) in a browser: each tab measured against Figma's frame at 1200 and
// 390 wide, with nine listings, seven owners and no offers (itemActivity.browser.tsx).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../../test-utils/browser/harness";

const page = browserPage("/src/features/shop/detail/components/itemActivity.browser.tsx", { aliases: true, dedupe: ["viem", "zod"], prebundle: ["react/jsx-runtime", "viem", "zod"] });
beforeAll(page.open, 120_000);
afterAll(page.close);

type Geometry = { height: number; tab: number; row: number | null; buy: number | null; pagerLayout: string | null };

async function measure(width: number): Promise<Record<string, Geometry>> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 2400, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until(`document.querySelectorAll('[data-testid="item-activity"]').length === 3 && document.fonts.status === "loaded" && !!document.querySelector('[data-testid="activity-make-offer"]') && document.querySelectorAll('[data-testid="activity-owner"]').length === 5`);
  return page.evaluate<Record<string, Geometry>>(`(() => {
    const out = {};
    for (const tab of ["listings", "owners", "offers"]) {
      const block = document.querySelector('#frame-' + tab + ' [data-testid="item-activity"]');
      const row = block.querySelector('[data-testid^="activity-"]:not([data-testid="activity-make-offer"])');
      const buy = block.querySelector('[data-testid="activity-buy"]');
      const nav = block.querySelector('nav[data-layout]');
      out[tab] = {
        height: Math.round(block.getBoundingClientRect().height),
        tab: Math.round(block.querySelector('[role="tab"]').getBoundingClientRect().height),
        row: row ? Math.round(row.getBoundingClientRect().height) : null,
        buy: buy ? Math.round(buy.getBoundingClientRect().height) : null,
        pagerLayout: nav ? nav.getAttribute('data-layout') : null,
      };
    }
    return out;
  })()`);
}

describe("when the activity block is drawn at Figma's desktop width", () => {
  it("should match Figma's desktop frame: 547px for every tab, 64px tabs, 60px rows, a 32px Buy and the numbered pages", async () => {
    const g = await measure(1280);
    expect(g.listings).toEqual({ height: 547, tab: 64, row: 60, buy: 32, pagerLayout: "numbers" });
    expect(g.owners).toEqual({ height: 547, tab: 64, row: 60, buy: null, pagerLayout: "numbers" });
    expect(g.offers).toEqual({ height: 547, tab: 64, row: null, buy: null, pagerLayout: null });
  }, 90_000);
});

describe("when the activity block is drawn at Figma's phone width", () => {
  it("should match Figma's mobile frames: 719, 519 and 689px, 35px tabs, stacked cards, a 44px Buy and the page counter", async () => {
    const g = await measure(390);
    expect(g.listings).toEqual({ height: 719, tab: 35, row: 96, buy: 44, pagerLayout: "counter" });
    expect(g.owners).toEqual({ height: 519, tab: 35, row: 56, buy: null, pagerLayout: "counter" });
    expect(g.offers).toEqual({ height: 689, tab: 35, row: null, buy: null, pagerLayout: null });
  }, 90_000);
});
