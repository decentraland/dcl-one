// @vitest-environment node
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserPage } from "../test-utils/browser/harness";

const page = browserPage("/src/features/create-landing/createLanding.browser.tsx", {
  aliases: true,
  publicDir: fileURLToPath(new URL("../../../../../library/ui/apps/sites/assets/", import.meta.url)),
  prebundle: ["react/jsx-runtime", "react-router", "@tanstack/react-query"],
});
beforeAll(page.open, 120_000);
afterAll(page.close);

it.each([
  [1100, "Join a Community of Creators"],
  [1280, "Join a Community of Creators"],
  [1280, "Benefit from a Creator-Centric Economy"],
  [1440, "Benefit from a Creator-Centric Economy"],
])("does not scroll the page sideways at %i px while the '%s' card grows on hover", async (width, title) => {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.load();
  const card = `[...document.querySelectorAll("h3")].find((h) => h.textContent === ${JSON.stringify(title)})?.closest("a")`;
  await page.until(card);
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const card = ${card};
    card.scrollIntoView({ block: "center" });
    const r = card.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await page.evaluate("Promise.all(document.getAnimations().map((a) => a.finished))");
  const overflow = await page.evaluate<{ scale: string; scrollWidth: number; clientWidth: number }>(`(() => ({
    scale: getComputedStyle(${card}.firstElementChild).transform,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))()`);
  expect(overflow.scale).toMatch(/^matrix\(1\.05,/);
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}, 30_000);

it.each([320, 390])("should keep both long Create links centered with room for keyboard focus at %i px", async (width) => {
  const errorStart = page.runtimeErrors.length;
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
  try {
    await page.load();
    await page.send("Page.bringToFront");
    for (const [href, label] of [
      ["/places", "Events".repeat(10)],
      ["/blog", "Read the latest community updates and news from Decentraland"],
    ]) {
      const link = `document.querySelector('section > a[data-arrow][href="${href}"]')`;
      await page.until(link);
      await page.evaluate(`(() => {
        const link = ${link};
        link.querySelector("span").textContent = ${JSON.stringify(label)};
        link.previousElementSibling.querySelector("a").focus();
      })()`);
      for (const type of ["keyDown", "keyUp"]) {
        await page.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      }
      const result = await page.evaluate<{ focused: boolean; left: number; right: number; fits: boolean }>(`(() => {
        const link = ${link};
        const box = link.getBoundingClientRect();
        const row = link.parentElement.getBoundingClientRect();
        const css = getComputedStyle(link);
        const extent = parseFloat(css.outlineOffset) + parseFloat(css.outlineWidth);
        return {
          focused: link.matches(":focus-visible") && css.outlineStyle !== "none" && extent >= 6,
          left: box.left - row.left,
          right: row.right - box.right,
          fits: link.scrollWidth <= link.clientWidth &&
            box.left - extent >= Math.max(0, row.left) &&
            box.right + extent <= Math.min(document.documentElement.clientWidth, row.right),
        };
      })()`);
      expect(result.focused).toBe(true);
      expect(result.left).toBeGreaterThanOrEqual(16);
      expect(result.left).toBeCloseTo(result.right, 0);
      expect(result.fits).toBe(true);
    }
    expect(page.runtimeErrors.slice(errorStart)).toEqual([]);
  } finally {
    await page.send("Emulation.clearDeviceMetricsOverride");
  }
}, 30_000);

it.each([
  [320, 568],
  [320, 719],
  [375, 667],
  [390, 719],
  [390, 844],
  [430, 932],
  [844, 390],
])("keeps the heading and focused action inside the hero at %i × %i", async (width, height) => {
  const errorStart = page.runtimeErrors.length;
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  try {
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await page.load();
    await page.send("Page.bringToFront");
    const label = width < 768 ? "Explore the Creator Docs" : "Download Creator Hub";
    const action = `[...document.querySelectorAll("section a")].find(a => a.textContent === ${JSON.stringify(label)})`;
    await page.until(`document.querySelector("h1 span")?.textContent === "Wearables" && ${action}?.offsetWidth`);
    const faces = await page.evaluate<number>('document.fonts.load("700 48px Inter", "Wearables").then(fonts => fonts.length)');
    expect(faces).toBeGreaterThan(0);
    await page.evaluate(`document.fonts.ready.then(() => ${action}.closest("section").nextElementSibling.focus())`);
    for (const type of ["keyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    }
    const box = await page.evaluate<{
      top: number; bottom: number; height: number; focused: boolean; extent: number; family: string;
    }>(`(() => {
      const action = ${action};
      const hero = action.closest("section").getBoundingClientRect();
      const css = getComputedStyle(action);
      return {
        top: document.querySelector("h1").getBoundingClientRect().top - hero.top,
        bottom: hero.bottom - action.getBoundingClientRect().bottom,
        height: hero.height,
        focused: action.matches(":focus-visible") && css.outlineStyle !== "none",
        extent: parseFloat(css.outlineOffset) + parseFloat(css.outlineWidth),
        family: getComputedStyle(document.querySelector("h1")).fontFamily.split(",")[0].trim(),
      };
    })()`);
    expect(box.family).toBe("Inter");
    expect(box.focused).toBe(true);
    expect(box.extent).toBeGreaterThan(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeGreaterThanOrEqual(box.extent);
    if (width === 430) {
      expect(box.height).toBeCloseTo(height * 0.9 - 96, 1);
      expect(Math.abs(box.top - box.bottom)).toBeLessThanOrEqual(1);
    }
    expect(page.runtimeErrors.slice(errorStart)).toEqual([]);
  } finally {
    await page.send("Emulation.setEmulatedMedia", { features: [] });
    await page.send("Emulation.clearDeviceMetricsOverride");
  }
}, 30_000);
