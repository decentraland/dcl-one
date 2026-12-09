// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/components/chrome/topBar.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);

const MENU = "header nav button[aria-haspopup=dialog]";

async function at(width: number) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until(`document.querySelector('[data-testid=balances]')`);
  return page.evaluate<{ scrollWidth: number; menuRight: number; barBalances: boolean }>(`(() => {
    const menu = document.querySelector(${JSON.stringify(MENU)});
    const balances = document.querySelector("[data-testid=balances]");
    return {
      scrollWidth: document.documentElement.scrollWidth,
      menuRight: menu.getBoundingClientRect().right,
      barBalances: balances.getClientRects().length > 0,
    };
  })()`);
}

describe.each([320, 360, 390, 430])("the signed-in Sites top bar at %ipx", (width) => {
  it("fits the viewport, menu button included", async () => {
    const bar = await at(width);
    expect(bar.scrollWidth).toBe(width);
    expect(bar.menuRight).toBeLessThanOrEqual(width);
  }, 30_000);

  it("lists the balances in the menu drawer instead of the bar", async () => {
    expect((await at(width)).barBalances).toBe(false);
    await page.evaluate(`document.querySelector(${JSON.stringify(MENU)}).click()`);
    await page.until(`document.querySelector("[role=dialog] [data-testid=balances]")`);
    expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBe(width);
  }, 30_000);
});

describe.each([768, 1440])("the signed-in Sites top bar at %ipx", (width) => {
  it("shows the balances in the bar and fits the viewport", async () => {
    const bar = await at(width);
    expect(bar.barBalances).toBe(true);
    expect(bar.scrollWidth).toBe(width);
  }, 30_000);
});
