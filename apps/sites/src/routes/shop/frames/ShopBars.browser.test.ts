// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "@/features/test-utils/browser/harness";

const page = browserPage("/src/routes/shop/frames/shopBars.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);

type Layer = { blur: string; background: string };
type Bars = { top: Layer; subnav: Layer };

async function bars(width: number, { shop, scrolled }: { shop: boolean; scrolled: boolean }) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until("typeof window.renderPage === 'function'");
  await page.evaluate(`window.renderPage(${shop})`);
  await page.until("document.querySelector('[data-section-subnav]')");
  await page.evaluate(`(() => {
    window.scrollTo(0, ${scrolled ? 400 : 0});
    window.dispatchEvent(new Event("scroll"));
  })()`);
  await page.until("true");
  await page.evaluate("Promise.all(document.getAnimations().map((a) => a.finished))");
  return page.evaluate<Bars>(`(() => {
    const layer = (el) => { const s = getComputedStyle(el, "::before"); return { blur: s.backdropFilter, background: s.backgroundColor }; };
    return { top: layer(document.querySelector("[data-site-layout] header")), subnav: layer(document.querySelector("[data-section-subnav]")) };
  })()`);
}

// An opaque colour: rgb() with no alpha, or color() with no "/ alpha" part.
const opaque = (color: string) => /^rgb\(/.test(color) || (/^color\(/.test(color) && !color.includes("/"));

describe("the Shop's pinned bars", () => {
  describe.each([1440, 390])("at %ipx", (width) => {
    it("draw no backdrop blur, so a pinned bar can't drop out for a frame while the page scrolls under it", async () => {
      for (const scrolled of [false, true]) {
        const shown = await bars(width, { shop: true, scrolled });
        expect(shown.top.blur).toBe("none");
        expect(shown.subnav.blur).toBe("none");
      }
    }, 60_000);

    it("keep their see-through scrims over the page field at the top of the page", async () => {
      const shown = await bars(width, { shop: true, scrolled: false });
      expect(shown.top.background).toBe("rgba(22, 21, 24, 0.4)");
      expect(shown.subnav.background).toBe("rgba(0, 0, 0, 0.2)");
    }, 60_000);

    it("turn opaque in one dark violet once the page scrolls, so nothing shows through them", async () => {
      const shown = await bars(width, { shop: true, scrolled: true });
      expect(opaque(shown.top.background), shown.top.background).toBe(true);
      expect(shown.subnav.background).toBe(shown.top.background);
    }, 60_000);
  });

  it("leave the bars outside the Shop blurred, as they were", async () => {
    const shown = await bars(1440, { shop: false, scrolled: true });
    expect(shown.top.blur).toBe("saturate(1.8) blur(20px)");
    expect(shown.subnav.blur).toBe("blur(12px)");
    expect(shown.top.background).toBe("rgba(22, 21, 24, 0.8)");
    expect(shown.subnav.background).toBe("rgba(0, 0, 0, 0.6)");
  }, 60_000);
});
