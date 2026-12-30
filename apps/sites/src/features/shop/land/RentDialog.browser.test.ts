// @vitest-environment node
// The rent dialog's buttons in Chromium: a click's default action runs after React drew the next step, so a button kept
// from one step to the next can submit the next one's form. jsdom doesn't show it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/shop/land/rentDialog.browser.tsx", {
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "viem", "zod"],
});
beforeAll(async () => {
  await page.open();
  await page.load();
}, 120_000);
afterAll(page.close);

const title = (text: string) => page.until(`[...document.querySelectorAll("dialog h3, dialog h2")].some((h) => h.textContent.trim() === ${JSON.stringify(text)})`);
/** A mouse's own click, or several in a row at one place: a script's holds the page's queue until it ends, so it never meets the redrawn button. */
async function press(label: string, clicks = 1) {
  const at = await page.evaluate<{ x: number; y: number }>(`(() => {
    const box = [...document.querySelectorAll("dialog button")].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  for (let clickCount = 1; clickCount <= clicks; clickCount++)
    for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount });
}
const confirms = () => page.evaluate<string>("document.documentElement.dataset.confirms");

describe("when the tenant goes back from Confirm with the total typed", () => {
  it("should send nothing until Confirm's own Continue is pressed", async () => {
    await title("Review");
    await press("Continue");
    await title("Confirm");
    await page.evaluate(`(document.querySelector("dialog input").focus(), true)`);
    await page.send("Input.insertText", { text: "30" });
    await press("Back");
    await title("Review");

    await press("Continue");
    await title("Confirm");
    // The submit a click sets off runs in the same task: one more turn of the page is past it.
    await page.evaluate("new Promise((resolve) => setTimeout(() => resolve(true), 50))");
    expect(await confirms()).toBe("0");

    await page.evaluate(`(document.querySelector("dialog input").focus(), true)`);
    await page.send("Input.insertText", { text: "30" });
    await press("Continue");
    await page.until(`document.documentElement.dataset.confirms !== "0"`);
    expect(await confirms()).toBe("1");
  });

  // At these sizes the two Continue buttons overlap, so the second click lands on Confirm's.
  it.each([
    [1280, 800],
    [390, 844],
  ])("should send nothing on a double click on Review's Continue, at %i by %i", async (width, height) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await page.load();
    await title("Review");
    await press("Continue");
    await title("Confirm");
    await page.evaluate(`(document.querySelector("dialog input").focus(), true)`);
    await page.send("Input.insertText", { text: "30" });
    await press("Back");
    await title("Review");

    await press("Continue", 2);
    await title("Confirm");
    await page.evaluate("new Promise((resolve) => setTimeout(() => resolve(true), 50))");
    expect(await confirms()).toBe("0");
  });
});
