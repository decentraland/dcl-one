// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage, type Point } from "../test-utils/browser/harness";

const page = browserPage("/src/features/shop/currencyTips.browser.tsx", { aliases: true });
beforeAll(async () => {
  await page.open();
  await page.load();
}, 120_000);
afterAll(page.close);

let loads = 0;

/** Reloads the fixture with this host (`on`, `off` or `none`) and, with `dialog`, the open dialog. */
async function visit(tips: "on" | "off" | "none", dialog = false) {
  const state = `tips=${tips}&dialog=${dialog ? 1 : 0}&load=${++loads}`;
  // A new document for each state, loaded by the harness (which waits for it to commit), never a reload from inside the
  // old one: a poll still running there when it unloads loses its page.
  await page.evaluate(`(sessionStorage.setItem("fixture", ${JSON.stringify(state)}), true)`);
  await page.load();
  await page.until(`document.documentElement.dataset.fixture === ${JSON.stringify(state)}`);
  await page.evaluate("document.fonts.ready.then(() => true)");
  await page.evaluate("Promise.all(document.getAnimations().map((a) => a.finished)).then(() => true)");
}

const move = (point: Point) => page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });

/** The text of every tip drawn and visible on the page. */
const tips = () =>
  page.evaluate<string[]>(`[...document.querySelectorAll('[role=tooltip]')]
    .filter((tip) => tip.getClientRects().length && tip.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    .map((tip) => tip.textContent)`);

/**
 * Whether the tip drawn is the topmost thing at its own centre: not behind a dialog or under its backdrop. A tip takes
 * no pointer, so it takes the hit only for this read.
 */
const tipOnTop = () =>
  page.evaluate<boolean>(`(() => {
    const tip = document.querySelector('[role=tooltip]');
    const r = tip.getBoundingClientRect();
    const was = tip.style.pointerEvents;
    tip.style.pointerEvents = 'auto';
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    tip.style.pointerEvents = was;
    return tip === hit || tip.contains(hit);
  })()`);

/** Moves the pointer onto the centre of the mark `selector` names, as a person's pointer would, and says what is there. */
async function hover(selector: string) {
  const point = await page.center(selector);
  // Off the marks first, so each hover is a fresh entry.
  await move({ x: 1010, y: 10 });
  await page.until("document.querySelectorAll('[role=tooltip]').length === 0");
  await move(point);
  // The mark or one of its shapes: an svg's paths take the hit.
  const hit = await page.evaluate<string | true>(`(() => {
    const mark = document.querySelector(${JSON.stringify(selector)});
    const at = document.elementFromPoint(${point.x}, ${point.y});
    return mark === at || mark.contains(at) || (at ? at.outerHTML.slice(0, 160) : "nothing");
  })()`);
  // Long enough for a tip that opens at once to be drawn, and for one that never opens to stay closed.
  await page.evaluate("new Promise((r) => setTimeout(r, 150)).then(() => new Promise((r) => requestAnimationFrame(r))).then(() => true)");
  return { point, hit, tips: await tips() };
}

const LOOSE = {
  ethereum: "[data-testid=loose-ethereum] svg",
  polygon: "[data-testid=loose-polygon] svg",
  credits: "[data-testid=loose-credits] svg",
};
const CARD_MARK = "[data-testid=card-price] img";
const DIALOG_COIN = "[data-testid=dialog-coin] img";
const OPTION = (n: number) => `[data-testid=dialog] label:nth-of-type(${n})`;
const MARKS = [LOOSE.ethereum, LOOSE.polygon, LOOSE.credits, CARD_MARK];
const DIALOG_MARKS = [DIALOG_COIN, `${OPTION(1)} img`, `${OPTION(2)} [id$="-price"] svg`, `${OPTION(3)} [id$="-price"] svg`];

/** The box of every element each selector names, rounded to the device pixel. */
const boxes = (selectors: string[]) =>
  page.evaluate<number[][]>(`${JSON.stringify(selectors)}.flatMap((s) => [...document.querySelectorAll(s)]).map((el) => {
    const r = el.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100);
  })`);

describe("when the Sites name the currency marks on hover", () => {
  it("names each loose mark on its own pixels, one tip at a time, with the build's chains", async () => {
    await visit("on");
    const seen: Record<string, string[]> = {};
    for (const [key, selector] of Object.entries(LOOSE)) {
      const { hit, tips } = await hover(selector);
      expect(hit, `${key} is the element under its own centre`).toBe(true);
      seen[key] = tips;
    }
    expect(seen).toEqual({ ethereum: ["MANA on Sepolia"], polygon: ["MANA on Polygon Amoy"], credits: ["Credits"] });
  }, 30_000);

  it("draws no tip on a card's mark, and the click still follows the card's link", async () => {
    await visit("on");
    const { point, tips } = await hover(CARD_MARK);
    expect(tips).toEqual([]);
    await page.press(point);
    await page.until("location.hash === '#card-link'");
  }, 30_000);

  it("names the full-colour coin in a dialog above the dialog, and its click still pays", async () => {
    await visit("on", true);
    const { point, hit, tips } = await hover(DIALOG_COIN);
    expect(hit).toBe(true);
    expect(tips).toEqual(["Credits"]);
    expect(await tipOnTop()).toBe(true);
    await page.press(point);
    await page.until("document.querySelector('[data-testid=dialog-pay]').dataset.paid === '1'");
  }, 30_000);

  it("names a payment option's marks, and a click on a mark still picks that option", async () => {
    await visit("on", true);
    const credits = await hover(`${OPTION(1)} img`);
    expect(credits.tips).toEqual(["Credits"]);
    const mana = await hover(`${OPTION(2)} [id$="-price"] svg`);
    expect(mana.hit).toBe(true);
    // The option draws Ethereum's MANA: on this test build, Sepolia's.
    expect(mana.tips).toEqual(["MANA on Sepolia"]);
    await page.press(mana.point);
    await page.until("document.querySelector('[data-testid=method]').textContent === 'mana'");
  }, 30_000);

  it("names a disabled option's mark without making the option pickable", async () => {
    await visit("on", true);
    const spent = await hover(`${OPTION(3)} [id$="-price"] svg`);
    expect(spent.tips).toEqual(["MANA on Sepolia"]);
    await page.press(spent.point);
    await page.evaluate("new Promise((r) => setTimeout(r, 100)).then(() => true)");
    expect(await page.evaluate<string>("document.querySelector('[data-testid=method]').textContent")).toBe("credits");
  }, 30_000);

  it("adds no tab stop: the keyboard meets the same controls as without the tips, and their amounts name the currency", async () => {
    const tabOrder = async () => {
      const stops: string[] = [];
      for (let n = 0; n < 8; n++) {
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        stops.push(
          await page.evaluate<string>(
            "(() => { const a = document.activeElement; return [a.tagName.toLowerCase(), a.dataset.testid ?? a.getAttribute('value') ?? a.getAttribute('aria-label') ?? ''].join(' ') })()",
          ),
        );
      }
      return stops;
    };
    await visit("off", true);
    const without = await tabOrder();
    await visit("on", true);
    const withTips = await tabOrder();
    expect(withTips).toEqual(without);
    expect(withTips.filter((stop) => /^(svg|img|span) /.test(stop))).toEqual([]);
    const pay = await page.evaluate<string>("document.querySelector('[data-testid=dialog-pay]').textContent");
    expect(pay).toContain("1,250 Credits");
  }, 30_000);

  it("leaves every mark and amount where it was without the tips", async () => {
    const selectors = [...MARKS, "[data-testid=loose] > span", "[data-testid=card-price]"];
    await visit("off");
    const off = await boxes(selectors);
    await visit("on");
    expect(await boxes(selectors)).toEqual(off);
    await visit("off", true);
    const dialogOff = await boxes([...DIALOG_MARKS, "[data-testid=dialog] > *"]);
    await visit("on", true);
    expect(await boxes([...DIALOG_MARKS, "[data-testid=dialog] > *"])).toEqual(dialogOff);
  }, 60_000);

  it("draws no tip anywhere without the provider, as the Explorer HUD draws the marks", async () => {
    await visit("none", true);
    for (const selector of DIALOG_MARKS) expect((await hover(selector)).tips, selector).toEqual([]);
    await visit("none");
    for (const selector of MARKS) expect((await hover(selector)).tips, selector).toEqual([]);
  }, 60_000);
});
