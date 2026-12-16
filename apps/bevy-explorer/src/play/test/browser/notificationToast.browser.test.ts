// @vitest-environment node
// A Credits toast's icon beside a long title: an SVG in a flex row can shrink, and jsdom has no layout, so this measures
// the box in Chrome or Chromium.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserPage } from "../../../../../sites/src/features/test-utils/browser/harness";

// Served from this package, with its Vitest aliases (@hud-host is this host).
const page = browserPage("/test/browser/notificationToast.tsx", {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  config: fileURLToPath(new URL("../../vitest.config.ts", import.meta.url)),
  aliases: true,
  dedupe: ["viem"],
  prebundle: ["react/jsx-runtime", "viem"],
});
beforeAll(async () => {
  await page.open();
  await page.load();
  await page.until("window.toast");
}, 120_000);
afterAll(page.close);

it("keeps a Credits toast's icon 40px square beside a title too long for one line", async () => {
  const long = "Credits added to your account ".repeat(12).trim();
  await page.evaluate(`window.toast(${JSON.stringify(long)}, ${JSON.stringify(long)})`);
  await page.until("document.querySelector('[aria-live] button svg')");
  const box = await page.evaluate<{ icon: number[]; toast: number; cut: boolean }>(`(() => {
    const toast = document.querySelector('[aria-live] button');
    const icon = toast.querySelector('svg').getBoundingClientRect();
    const title = [...toast.querySelectorAll('span')].find((el) => el.childElementCount === 0);
    return { icon: [icon.width, icon.height], toast: toast.offsetWidth, cut: title.scrollWidth > title.clientWidth };
  })()`);
  expect(box.cut).toBe(true);
  expect(box.toast).toBe(340);
  expect(box.icon).toEqual([40, 40]);
});
