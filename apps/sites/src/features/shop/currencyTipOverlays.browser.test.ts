// @vitest-environment node
// The currency tips inside the overlays that are not the shared Modal: the checkout shell, the Creators modal, the
// Creators sale dialog and the cart drawer (a modal <dialog>, in the top layer). Each draws its tips into itself, above
// the page, and its Escape closes an open tip before the overlay; only a real browser stacks and draws them.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../test-utils/browser/harness";
import { hoverMark, leaveMarks, pressEscape, tipOnTop, tipPlacement, visibleTips } from "../test-utils/browser/tips";

const page = browserPage("/src/features/shop/currencyTipOverlays.browser.tsx", {
  // library/ has no node_modules: viem and zod resolve to Sites' copies. The checkout's module reaches @dcl/schemas,
  // which ships CommonJS.
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "react-router", "@tanstack/react-query", "viem", "zod", "@dcl/schemas"],
});
beforeAll(async () => {
  await page.open();
  await page.load();
}, 120_000);
afterAll(page.close);

let loads = 0;

type Overlay = "checkout" | "creators" | "sale" | "drawer";

/** Loads the fixture with `overlay` open (and `extra`, such as `busy=1`), as a new document. */
async function visit(overlay: Overlay, extra = "") {
  const state = `overlay=${overlay}${extra ? `&${extra}` : ""}&load=${++loads}`;
  await page.evaluate(`(sessionStorage.setItem("fixture", ${JSON.stringify(state)}), true)`);
  await page.load();
  await page.until(`document.documentElement.dataset.fixture === ${JSON.stringify(state)}`);
  await page.evaluate("document.fonts.ready.then(() => true)");
  if (overlay === "sale") {
    // The sale dialog's amounts are on its review: a discount picked, then Continue.
    await page.press(await page.center("[data-testid=creator-sale-pct-30]"));
    await page.press(await page.center("[data-testid=creator-sale-continue]"));
    await page.until("document.querySelector('[data-testid=creator-sale-review]') !== null");
  }
  await page.evaluate("Promise.all(document.getAnimations().map((a) => a.finished)).then(() => true)");
}

const HOSTS: { overlay: Overlay; root: string; mark: string; name: string }[] = [
  { overlay: "checkout", root: "[data-testid=checkout]", mark: "[data-testid=checkout-head-balance] img", name: "Credits" },
  { overlay: "creators", root: "[data-testid=creators-modal]", mark: "[data-testid=creators-price] [data-sale-icon]", name: "Credits" },
  { overlay: "sale", root: "[data-testid=creator-sale-review]", mark: "[data-testid=review-now] [data-sale-icon]", name: "Credits" },
  { overlay: "drawer", root: "[data-testid=cart-drawer][open]", mark: "[data-testid=cart-drawer-total] .shop-price__mark", name: "Credits" },
];

/** The focused element, as a short description. */
const focused = () =>
  page.evaluate<string>(
    "(() => { const a = document.activeElement; return a ? [a.tagName.toLowerCase(), a.dataset.testid ?? a.getAttribute('aria-label') ?? ''].join(' ') : 'none' })()",
  );
const isOpen = (root: string) => page.evaluate<boolean>(`document.querySelector(${JSON.stringify(root)}) !== null`);
const closes = () => page.evaluate<string | null>("document.documentElement.dataset.closed ?? null");

describe.each(HOSTS)("a currency tip in the $overlay overlay", ({ overlay, root, mark, name }) => {
  it("draws one tip, above the overlay and beside its mark", async () => {
    await visit(overlay);
    const { hit, tips } = await hoverMark(page, mark);
    expect(hit, "the mark is the element under its own centre").toBe(true);
    expect(tips).toEqual([name]);
    expect(await tipOnTop(page)).toBe(true);
    const { gap, offset } = await tipPlacement(page, mark);
    expect(gap).toBeGreaterThanOrEqual(2);
    expect(gap).toBeLessThanOrEqual(12);
    expect(offset).toBeLessThanOrEqual(1);
    expect(await page.evaluate<string[]>("window.requests")).toEqual([]);
  }, 30_000);

  it("closes the tip alone on the first Escape, focus kept, and the overlay on the next", async () => {
    await visit(overlay);
    await hoverMark(page, mark);
    const before = await focused();
    await pressEscape(page);
    expect(await visibleTips(page)).toEqual([]);
    expect(await isOpen(root)).toBe(true);
    expect(await closes()).toBe(null);
    expect(await focused()).toBe(before);
    await pressEscape(page);
    expect(await closes()).toBe("1");
  }, 30_000);

  it("leaves no tip holding Escape once the pointer has left its mark", async () => {
    await visit(overlay);
    await hoverMark(page, mark);
    await leaveMarks(page, await page.center(root));
    await pressEscape(page);
    expect(await closes()).toBe("1");
  }, 30_000);
});

describe("a cart drawer whose focus fell to the page", () => {
  it("closes the tip alone on the first Escape after a line's removal, and the drawer once on the next", async () => {
    await visit("drawer", "lines=2");
    await page.press(await page.center("[data-testid=cart-drawer] button[aria-label='Remove Shoe']"));
    await page.until("document.querySelector(\"[data-testid=cart-drawer] button[aria-label='Remove Shoe']\") === null");
    // The removed line's button took focus with it: the press reaches the dialog only as its cancel.
    expect(await focused()).toBe("body ");
    const { tips } = await hoverMark(page, HOSTS[3]!.mark);
    expect(tips).toEqual(["Credits"]);
    await pressEscape(page);
    expect(await visibleTips(page)).toEqual([]);
    expect(await isOpen(HOSTS[3]!.root)).toBe(true);
    expect(await closes()).toBe(null);
    await pressEscape(page);
    await page.until("document.documentElement.dataset.closed !== undefined");
    expect(await closes()).toBe("1");
    expect(await isOpen(HOSTS[3]!.root)).toBe(false);
  }, 30_000);
});

describe("an overlay's controls with its tips", () => {
  it("still pays from the checkout after a tip has shown", async () => {
    await visit("checkout");
    await hoverMark(page, HOSTS[0]!.mark);
    await page.press(await page.center("[data-testid=checkout-pay]"));
    await page.until("document.querySelector('[data-testid=checkout-pay]').dataset.paid === '1'");
    expect(await isOpen(HOSTS[0]!.root)).toBe(true);
  }, 30_000);

  it("still presses the Creators modal's action after a tip has shown", async () => {
    await visit("creators");
    await hoverMark(page, HOSTS[1]!.mark);
    await page.press(await page.center("[data-testid=creators-action]"));
    await page.until("document.querySelector('[data-testid=creators-action]').dataset.pressed === '1'");
    expect(await isOpen(HOSTS[1]!.root)).toBe(true);
  }, 30_000);

  it("still goes back from the sale review after a tip has shown", async () => {
    await visit("sale");
    await hoverMark(page, HOSTS[2]!.mark);
    await page.press(await page.center("[data-testid=creator-sale-back]"));
    await page.until("document.querySelector('[data-testid=creator-sale-modal]') !== null");
  }, 30_000);

  it("still closes the drawer from its button after a tip has shown", async () => {
    await visit("drawer");
    await hoverMark(page, HOSTS[3]!.mark);
    await page.press(await page.center("[data-testid=cart-drawer] button[aria-label=Close]"));
    await page.until("document.documentElement.dataset.closed === '1'");
  }, 30_000);
});

describe("an overlay that refuses to close", () => {
  it("closes the checkout's tip on Escape, and the next Escape still meets the purchase in flight", async () => {
    await visit("checkout", "busy=1");
    await hoverMark(page, HOSTS[0]!.mark);
    await pressEscape(page);
    expect(await visibleTips(page)).toEqual([]);
    expect(await closes()).toBe(null);
    await pressEscape(page);
    // Asked, and refused: the dialog stays while the purchase runs.
    expect(await closes()).toBe("1");
    expect(await isOpen(HOSTS[0]!.root)).toBe(true);
  }, 30_000);

  it("closes the Creators modal's tip on Escape, and the next Escape still meets the submit in flight", async () => {
    await visit("creators", "locked=1");
    await hoverMark(page, HOSTS[1]!.mark);
    await pressEscape(page);
    expect(await visibleTips(page)).toEqual([]);
    await pressEscape(page);
    expect(await closes()).toBe(null);
    expect(await isOpen(HOSTS[1]!.root)).toBe(true);
  }, 30_000);
});
