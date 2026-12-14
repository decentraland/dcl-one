// @vitest-environment node
// The wallet's two steps keep their words at a phone's width inside the Shop's body, a size container: the design
// system's Step hides its label only in the Stepper's own row (Stepper.module.css), never down this list. Measured in
// Chrome or Chromium, as jsdom applies no container query.
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserPage } from "../../../test-utils/browser/harness";

const page = browserPage("/src/features/shop/checkout/components/authorizeStep.browser.tsx", {
  // library/ has no node_modules: viem resolves to Sites' copy.
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "viem", "zod"],
});
beforeAll(page.open, 120_000);
afterAll(page.close);

type Label = { text: string; width: number; hidden: boolean };

it.each([360, 1440])("at %i px both steps show their words", async (width) => {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until(`document.querySelector('[aria-label="In your wallet"] li')`);
  const labels = await page.evaluate<Label[]>(`[...document.querySelectorAll('[aria-label="In your wallet"] li')].map((li) => {
    const label = li.lastElementChild;
    const style = getComputedStyle(label);
    return { text: label.textContent, width: Math.round(label.getBoundingClientRect().width), hidden: style.position === "absolute" || style.clipPath !== "none" };
  })`);
  expect(labels.map((l) => l.text)).toEqual(["Clear the earlier approval of 0.24 MANA", "Approve up to 2.04 MANA"]);
  for (const label of labels) {
    expect(label.hidden).toBe(false);
    expect(label.width).toBeGreaterThan(100);
  }
}, 30_000);
