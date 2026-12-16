// @vitest-environment node
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/social/report/report.browser.tsx", {
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "react-router", "@tanstack/react-query", "viem", "viem/accounts", "zod", "@dcl/schemas"],
});
beforeAll(page.open, 120_000);
afterAll(page.close);

it("keeps both report headings inside the card content while the page and card gutters change", async () => {
  try {
    await page.load();
    for (const title of ["Report User", "Report Submitted"]) {
      if (title === "Report Submitted") await page.evaluate("document.getElementById('confirmation').click()");
      await page.until(`document.querySelector('main h1')?.textContent === '${title}'`);
      await page.evaluate("document.fonts.ready.then(() => true)");
      for (const width of [320, 359, 360, 390, 767, 768, 1024]) {
        await page.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: false });
        const bounds = await page.evaluate<{
          size: string;
          pagePadding: number;
          cardPadding: number;
          fits: boolean;
          lines: number;
          overflow: number;
        }>(`(() => {
          const heading = document.querySelector('main h1');
          const card = heading.parentElement.parentElement;
          const cardRect = card.getBoundingClientRect();
          const cardStyle = getComputedStyle(card);
          const cardPadding = parseFloat(cardStyle.paddingLeft);
          const text = document.createRange();
          text.selectNodeContents(heading);
          const rect = text.getBoundingClientRect();
          const style = getComputedStyle(heading);
          return {
            size: style.fontSize,
            pagePadding: parseFloat(getComputedStyle(heading.closest('main')).paddingLeft),
            cardPadding,
            fits: rect.left >= cardRect.left + cardPadding - 1 && rect.right <= cardRect.right - parseFloat(cardStyle.paddingRight) + 1,
            lines: Math.round(heading.offsetHeight / parseFloat(style.lineHeight)),
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        })()`);
        const context = `${title} at ${width}px`;
        expect.soft(bounds.size, context).toBe(width < 768 ? "32px" : "48px");
        const pagePadding = width < 768 ? 16 : 32;
        const desktopPadding = title === "Report User" ? 64 : 72;
        expect.soft(bounds.pagePadding, context).toBe(pagePadding);
        expect.soft(bounds.cardPadding, context).toBe(width < 1024 ? pagePadding : desktopPadding);
        expect.soft(bounds.fits, context).toBe(true);
        if (title === "Report User") expect.soft(bounds.lines, context).toBe(1);
        expect.soft(bounds.overflow, context).toBeLessThanOrEqual(0);
      }
    }
    expect(page.runtimeErrors).toEqual([]);
  } finally {
    await page.send("Emulation.clearDeviceMetricsOverride");
  }
}, 30_000);
