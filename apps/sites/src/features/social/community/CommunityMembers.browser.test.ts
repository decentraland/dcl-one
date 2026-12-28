// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/social/community/communityMembers.browser.tsx", {
  aliases: true,
  prebundle: ["@dcl/one-ui", "react/jsx-runtime"],
});
const SCROLLER = `document.querySelector('[role="group"][aria-labelledby]')`;
const PANEL = `${SCROLLER}.closest('[role="tabpanel"]')`;

async function windowOf(width: number, height: number) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await page.until(`innerWidth === ${width} && innerHeight === ${height} && ${SCROLLER}`);
  return page.evaluate<{ panel: number; scroller: number; section: number; fadeBelow: boolean }>(`(() => {
    const scroller = ${SCROLLER};
    return {
      panel: ${PANEL}.getBoundingClientRect().height,
      scroller: scroller.getBoundingClientRect().height,
      section: scroller.parentElement.getBoundingClientRect().height,
      fadeBelow: scroller.dataset.fadeBelow === "true",
    };
  })()`);
}

beforeAll(async () => {
  await page.open();
  await page.send("Page.bringToFront");
  await page.load();
  await page.until(SCROLLER);
}, 120_000);
afterAll(page.close);

describe("the community Members column", () => {
  it("grows with the window's height from 991px, as much as the window does", async () => {
    const short = await windowOf(1366, 900);
    const tall = await windowOf(1366, 1200);
    // The column's floor is the window's height less 420px: 480px at 900 and 780px at 1200.
    expect(short.panel).toBeCloseTo(480, 0);
    expect(tall.panel).toBeCloseTo(780, 0);
    expect(tall.scroller - short.scroller).toBeCloseTo(300, 0);
    expect(short.fadeBelow).toBe(true);
  }, 30_000);

  it("keeps the column at its 400px floor in a short window", async () => {
    expect((await windowOf(1366, 700)).panel).toBeCloseTo(400, 0);
  }, 30_000);

  it("never grows the list past the window", async () => {
    // At 400 tall the column keeps its 400px floor, so only the window's cap (its height less 32px) holds the list.
    const { panel, section } = await windowOf(1366, 400);
    expect(panel).toBeCloseTo(400, 0);
    expect(section).toBeCloseTo(400 - 32, 0);
  }, 30_000);

  it("keeps the fixed 350px list below 991px", async () => {
    expect((await windowOf(990, 900)).scroller).toBeCloseTo(350, 0);
    expect((await windowOf(990, 1200)).scroller).toBeCloseTo(350, 0);
  }, 30_000);
});
