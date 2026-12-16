// @vitest-environment node
// PaymentOption's check box in both modes, the radio and the checkbox (`multiple`), measured in Chrome or Chromium: on
// a phone the design draws its small box (16px in a 28px target) with or without a touch screen, the row being the
// hit area; on a desktop the regular one (20px in 32px, 44px with touch). jsdom applies no media query.
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserPage } from "../test-utils/browser/harness";

const page = browserPage("/src/features/shop/paymentOption.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);

type Box = { target: number; box: number };

/** Each control's target (its root, which the native input covers) and its drawn box, in CSS pixels. */
const measure = () =>
  page.evaluate<Record<string, Box>>(`Object.fromEntries(["radio", "checkbox"].map((id) => {
    const root = document.querySelector('[data-testid="' + id + '"]').parentElement;
    return [id, { target: Math.round(root.getBoundingClientRect().width), box: Math.round(root.children[2].getBoundingClientRect().width) }];
  }))`);

async function at(width: number, touch: boolean) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setTouchEmulationEnabled", touch ? { enabled: true, maxTouchPoints: 1 } : { enabled: false });
  await page.load();
  await page.until("document.querySelector('[data-testid=checkbox]') !== null");
  return measure();
}

it.each([false, true])("draws both modes' small box on a phone, touch %s", async (touch) => {
  const sizes = await at(390, touch);
  expect(sizes).toEqual({ radio: { target: 28, box: 16 }, checkbox: { target: 28, box: 16 } });
}, 30_000);

it.each([
  [false, 32],
  [true, 44],
])("keeps both modes' regular box on a desktop, touch %s", async (touch, target) => {
  const sizes = await at(1440, touch);
  expect(sizes).toEqual({ radio: { target, box: 20 }, checkbox: { target, box: 20 } });
}, 30_000);
