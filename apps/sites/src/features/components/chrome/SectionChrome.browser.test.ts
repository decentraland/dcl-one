// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/components/chrome/sectionChrome.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);

type Paint = { image: string; color: string; bar: string; transition: string };

// Which of two equally specific sheets wins depends on load order, and a client navigation changes that order.
async function paint(width: number, { section, sectionSheet, scrolled }: { section: boolean; sectionSheet: "first" | "last"; scrolled: boolean }) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until("typeof window.renderPage === 'function'");
  await page.evaluate(`window.renderPage(${section})`);
  await page.until("document.querySelector('[data-site-layout] header')");
  await page.evaluate(`(() => {
    const sheet = document.querySelector('style[data-vite-dev-id*="SectionSubnav.module.css"]');
    if (${sectionSheet === "first"}) document.head.prepend(sheet); else document.head.append(sheet);
    window.scrollTo(0, ${scrolled ? 400 : 0});
    window.dispatchEvent(new Event("scroll"));
  })()`);
  await page.until("true");
  await page.evaluate("Promise.all(document.getAnimations().map((a) => a.finished))");
  return page.evaluate<Paint>(`(() => {
    const layout = getComputedStyle(document.querySelector("[data-site-layout]"));
    const bar = getComputedStyle(document.querySelector("[data-site-layout] header"), "::before");
    return { image: layout.backgroundImage, color: layout.backgroundColor, bar: bar.backgroundColor, transition: bar.transitionDuration };
  })()`);
}

describe.each([1440, 900, 390])("at %ipx", (width) => {
  it.each(["first", "last"] as const)("paints the violet field under a section sub nav whose sheet loads %s", async (sectionSheet) => {
    const top = await paint(width, { section: true, sectionSheet, scrolled: false });
    expect(top.image).toMatch(/^radial-gradient\(/);
    expect(top.color).toBe("rgb(50, 19, 76)");
  }, 30_000);

  it("keeps the bar's light scrim at the top and deepens it once the page scrolls", async () => {
    const top = await paint(width, { section: true, sectionSheet: "last", scrolled: false });
    const scrolled = await paint(width, { section: true, sectionSheet: "last", scrolled: true });
    expect(top.bar).toBe("rgba(22, 21, 24, 0.4)");
    expect(scrolled.bar).toBe("rgba(22, 21, 24, 0.8)");
    expect(top.transition).toBe("0.25s");
  }, 30_000);

  it("leaves a page without a section sub nav on the dark page and its own bar", async () => {
    const plain = await paint(width, { section: false, sectionSheet: "last", scrolled: true });
    expect(plain.image).toBe("none");
    expect(plain.color).toBe("rgb(22, 21, 24)");
    expect(plain.bar).toBe(width < 992 ? "rgba(22, 21, 24, 0.75)" : "rgba(22, 21, 24, 0.4)");
    expect(plain.transition).toBe("0s");
  }, 30_000);
});
