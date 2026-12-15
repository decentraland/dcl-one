// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/components/chrome/notifications.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
type Layout = { panel: Box; bell: Box; close: Box; title: { size: string; weight: string } };

const PANEL = "header dialog[open]";

async function at(width: number, height: number) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until(`document.querySelector(${JSON.stringify(PANEL)})`);
  await page.evaluate("document.fonts.ready.then(() => true)");
  return page.evaluate<Layout>(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } };
    const panel = document.querySelector(${JSON.stringify(PANEL)});
    const title = getComputedStyle(panel.querySelector("h2"));
    return {
      panel: box(panel),
      bell: box(document.querySelector('header nav button[aria-label^="Notifications"]')),
      close: box(panel.querySelector('button[aria-label="Close"]')),
      title: { size: title.fontSize, weight: title.fontWeight },
    };
  })()`);
}

describe("the notifications panel on a 1440px desktop", () => {
  let layout: Layout;
  beforeAll(async () => {
    layout = await at(1440, 900);
  }, 60_000);

  it("hangs 420px wide under the bell, ending at its right edge, instead of sitting in the middle of the page", () => {
    expect(layout.panel.width).toBe(420);
    expect(layout.panel.top).toBeGreaterThan(layout.bell.bottom);
    expect(layout.panel.right).toBeGreaterThanOrEqual(layout.bell.right);
    expect(layout.panel.right - layout.bell.right).toBeLessThan(24);
    expect(layout.panel.left).toBeGreaterThan(1440 / 2);
  });

  it("titles it in heading/4 and keeps the close out of sight", () => {
    expect(layout.title).toEqual({ size: "20px", weight: "600" });
    expect(layout.close.width).toBeLessThanOrEqual(1);
  });
});

describe("the notifications panel on a 390px phone", () => {
  let layout: Layout;
  beforeAll(async () => {
    layout = await at(390, 780);
  }, 60_000);

  it("fills the screen", () => {
    expect(layout.panel).toMatchObject({ left: 0, top: 0, width: 390, height: 780 });
  });

  it("shows the 30px close inside it", () => {
    expect(layout.close.width).toBe(30);
    expect(layout.close.height).toBe(30);
    expect(layout.close.right).toBeLessThanOrEqual(390 - 16);
  });
});

describe("the notifications panel's dismissal on a desktop", () => {
  const BELL = 'header nav button[aria-label^="Notifications"]';
  const open = () => page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(PANEL)}))`);
  const bellFocused = () => page.evaluate<boolean>(`document.activeElement === document.querySelector(${JSON.stringify(BELL)})`);

  async function reopen() {
    await at(1440, 900);
    // The fixture opens with the panel up; the bell closes it and opens it again, as a visitor's click does.
    await page.press(await page.center(BELL));
    await page.until(`!document.querySelector(${JSON.stringify(PANEL)})`);
    await page.press(await page.center(BELL));
    await page.until(`document.querySelector(${JSON.stringify(PANEL)})`);
  }

  it("closes on Escape and gives the focus back to the bell", async () => {
    await reopen();
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.until(`!document.querySelector(${JSON.stringify(PANEL)})`);
    expect(await open()).toBe(false);
    expect(await bellFocused()).toBe(true);
  }, 60_000);

  it("closes on a click outside it", async () => {
    await reopen();
    await page.press({ x: 200, y: 600 });
    await page.until(`!document.querySelector(${JSON.stringify(PANEL)})`);
    expect(await open()).toBe(false);
  }, 60_000);
});
