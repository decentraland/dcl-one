// @vitest-environment node
// The in-world Shop shows a MANA price with two decimals at most, rounded up, on one line; an amount under 0.01 keeps
// its digits, so a copy resold for one wei shows 18 decimals, longer than its card is wide. Such a price goes on over
// more lines inside its card, its item panel and its NAME card, never past their edge into the next card or over the
// item's name. jsdom has no layout, so this drives Chrome or Chromium.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../../../../sites/src/features/test-utils/browser/harness";

// Served from this package, with its Vitest aliases (@hud-host is this host).
const page = browserPage("/test/browser/inWorldShopLongPrices.tsx", {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  config: fileURLToPath(new URL("../../vitest.config.ts", import.meta.url)),
  aliases: true,
  dedupe: ["viem", "@tanstack/react-query"],
  prebundle: ["react/jsx-runtime", "viem", "@tanstack/react-query"],
});
const { evaluate } = page;

const APP = "document.querySelector('iframe')?.contentDocument";
/** The prices the page's fixtures resell for, as the Shop shows them. */
const ONE_WEI = "0.000000000000000001";
/** 1.123456789123456789 MANA, rounded up to two decimals; the exact amount stays in the title. */
const ALL_DECIMALS = "1.123456789123456789";
const ROUNDED = "1.13";
const ORDINARY = "1,250";
/** The insets of an item card's info (space/16), of the item panel's (24px) and of a NAME card's (11px). */
const CARD_INSET = 16;
const PANEL_INSET = 24;
const NAME_CARD_INSET = 11;

type Box = { left: number; right: number; top: number; bottom: number };
type Price = { text: string; title: string; lines: Box[]; mark: Box | null };

/** Waits up to `ms` for the expression to be true in the page, then for two frames. Asked from here: one question to
 * the browser may take at most 30 s. */
async function until(expression: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await evaluate<boolean>(`(() => { try { return !!(${expression}) } catch { return false } })()`))) {
    if (Date.now() > end) throw new Error(`timed out: ${expression}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
}

// In the page: the box of an element, and of a price (the element its title names as MANA) the text's own line boxes,
// one per line, the mark's box and the figure as written.
const HELPERS = `
  const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } };
  const price = (within) => {
    const el = within.querySelector('[title$=" MANA"]');
    if (!el) return null;
    const doc = el.ownerDocument, rects = [];
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { const range = doc.createRange(); range.selectNodeContents(n); rects.push(...range.getClientRects()) }
    const lines = rects.filter((r) => r.width > 0).reduce((acc, r) => {
      const same = acc.find((l) => Math.abs(l.top - r.top) < 2);
      if (same) { same.left = Math.min(same.left, r.left); same.right = Math.max(same.right, r.right) }
      else acc.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      return acc;
    }, []);
    const mark = el.querySelector('svg');
    return { text: el.textContent, title: el.title, lines, mark: mark ? box(mark) : null };
  };
  const button = (label) => [...${APP}.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent).trim() === label);
`;
const inPage = <T>(body: string) => evaluate<T>(`(() => { ${HELPERS} ${body} })()`);

/** The item card named `name`, its price, and the left edge of every other card on its row. */
const card = (name: string) =>
  inPage<{ card: Box; price: Price; others: number[] }>(`
    const cards = [...${APP}.querySelectorAll('article')];
    const own = cards.find((a) => a.textContent.includes(${JSON.stringify(name)}));
    const c = box(own);
    const others = cards.filter((a) => a !== own).map(box).filter((b) => Math.abs(b.top - c.top) < 2).map((b) => b.left);
    return { card: c, price: price(own), others };
  `);

/** The NAME card of `name`, its price, and the left edge of every other NAME card on its row. */
const nameCard = (name: string) =>
  inPage<{ card: Box; price: Price; others: number[] }>(`
    const cards = [...${APP}.querySelectorAll('button[aria-label$=".dcl.eth"]')].map((b) => b.parentElement);
    const own = button(${JSON.stringify(`${name}.dcl.eth`)}).parentElement;
    const c = box(own);
    const others = cards.filter((a) => a !== own).map(box).filter((b) => Math.abs(b.top - c.top) < 2).map((b) => b.left);
    return { card: c, price: price(own), others };
  `);

// In the page: the item's name in its panel, its box and its lines as drawn, one character's box at a time.
const NAME_SHOWN = `
  const nameShown = (aside, name) => {
    const shown = aside.querySelector('[title=' + JSON.stringify(name) + ']');
    const text = shown.firstChild, range = shown.ownerDocument.createRange(), lines = [];
    for (let i = 0; i < text.length; i++) {
      range.setStart(text, i); range.setEnd(text, i + 1);
      const top = range.getClientRects()[0]?.top;
      const line = lines.find((l) => Math.abs(l.top - top) < 2);
      if (line) line.text += text.data[i]; else lines.push({ top, text: text.data[i] });
    }
    return { name: box(shown), nameLines: lines.map((l) => l.text.trim()) };
  };
`;

/** Opens the item panel of `name`, whatever its price: the box and text of what stands beside the item's name. */
const pricePanel = async (name: string) => {
  await inPage(`button(${JSON.stringify(name)}).click()`);
  await until(`${APP}.querySelector('aside[aria-label=${JSON.stringify(name)}]')`);
  return inPage<{ panel: Box; price: Box; text: string; name: Box; nameLines: string[] }>(`${NAME_SHOWN}
    const aside = ${APP}.querySelector('aside[aria-label=${JSON.stringify(name)}]');
    const shown = aside.querySelector('[title=${JSON.stringify(name)}]').parentElement.nextElementSibling.firstElementChild.firstElementChild;
    return { panel: box(aside), price: box(shown), text: shown.textContent.trim(), ...nameShown(aside, ${JSON.stringify(name)}) };
  `);
};

/** Opens the item panel of `name`: its box, its price and the box of the item's name. */
const panel = async (name: string) => {
  await inPage(`button(${JSON.stringify(name)}).click()`);
  await until(`${APP}.querySelector('aside[aria-label=${JSON.stringify(name)}] [title$=" MANA"]')`);
  return inPage<{ panel: Box; price: Price; name: Box; nameLines: string[] }>(`${NAME_SHOWN}
    const aside = ${APP}.querySelector('aside[aria-label=${JSON.stringify(name)}]');
    return { panel: box(aside), price: price(aside), ...nameShown(aside, ${JSON.stringify(name)}) };
  `);
};

/** The button labelled `label`, as an expression in the page. */
const btn = (label: string) =>
  `[...${APP}.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent).trim() === ${JSON.stringify(label)})`;
const NETWORKS = `${APP}.querySelector('[role=radiogroup][aria-label=Network]')`;

/** Picks `network` in the filters, as a buyer does to see the items on Ethereum, and closes them. */
async function pickNetwork(network: string) {
  const radio = `[...${APP}.querySelectorAll('[role=radio]')].find((r) => r.textContent.trim() === ${JSON.stringify(network)})`;
  await until(btn("Filters"));
  await evaluate(`${btn("Filters")}.click()`);
  await until(`${NETWORKS} || ${btn("Advanced filters")}`);
  if (!(await evaluate<boolean>(`!!${NETWORKS}`))) await evaluate(`${btn("Advanced filters")}.click()`);
  await until(radio);
  await evaluate(`${radio}.click()`);
  await until(`${radio}.getAttribute('aria-checked') === 'true'`);
  await evaluate(`${btn("Filters")}.click()`);
  await until(`!${NETWORKS}`);
}

/** Every line of the price and its mark, at its own `size`, lie between `left` and `right`. */
function expectWithin(price: Price, size: number, left: number, right: number) {
  expect(price.mark, "the MANA mark").not.toBeNull();
  expect(price.mark!.right - price.mark!.left, "the mark's width").toBeCloseTo(size, 0);
  for (const part of [price.mark!, ...price.lines]) {
    expect(part.left).toBeGreaterThanOrEqual(left - 0.5);
    expect(part.right).toBeLessThanOrEqual(right + 0.5);
  }
}

beforeAll(async () => {
  await page.open();
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await until(`${APP}?.querySelector('[role=tab]') && [...${APP}.fonts].some((f) => f.family.replace(/"/g, '') === 'Inter' && f.status === 'loaded') && ${APP}.fonts.status === 'loaded'`, 90_000);
  await inPage(`[...${APP}.querySelectorAll('[role=tab]')].find((t) => t.textContent === 'Wearables').click()`);
  await pickNetwork("Ethereum");
  // the resale prices read in: the figures are on the cards
  await until(`[...${APP}.querySelectorAll('article [title$=" MANA"]')].length === 6`);
}, 180_000);
afterAll(page.close);

describe("a MANA price in the in-world Shop", () => {
  it("under 0.01 keeps its digits, going on over more lines inside its card, clear of the cards beside it", async () => {
    const { card: c, price, others } = await card("Penny Hat");
    expect(price.text).toBe(ONE_WEI);
    expect(price.lines.length).toBeGreaterThan(1);
    expectWithin(price, 16, c.left + CARD_INSET, c.right - CARD_INSET);
    expect(others.length, "cards beside it").toBeGreaterThan(0);
    for (const left of others.filter((l) => l > c.left)) for (const line of price.lines) expect(line.right).toBeLessThan(left);
  });

  it.each([
    ["Long Cape", ROUNDED, ALL_DECIMALS],
    ["Dragon Helmet", ORDINARY, ORDINARY],
  ])("shows two decimals at most on %s's card, on one line, the exact amount in its title", async (name, figure, exact) => {
    const { card: c, price } = await card(name);
    expect(price.text).toBe(figure);
    expect(price.title).toBe(`${exact} MANA`);
    expect(price.lines).toHaveLength(1);
    expectWithin(price, 16, c.left + CARD_INSET, c.right - CARD_INSET);
  });

  it("shows two decimals at most in the item panel, on one line", async () => {
    const seen = await panel("Long Cape");
    expect(seen.price.text).toBe(ROUNDED);
    expect(seen.price.lines).toHaveLength(1);
    expectWithin(seen.price, 24, seen.panel.left + PANEL_INSET, seen.panel.right - PANEL_INSET);
  });

  it("under 0.01 goes on over more lines inside the item panel, beside the item's name", async () => {
    const name = "Penny Hat";
    const seen = await panel(name);
    expect(seen.price.text).toBe(ONE_WEI);
    expect(seen.price.lines.length).toBeGreaterThan(1);
    expectWithin(seen.price, 24, seen.panel.left + PANEL_INSET, seen.panel.right - PANEL_INSET);
    // the price takes 62% of the row at most: the name keeps the rest, breaking between its words only, clear of it
    const start = Math.min(seen.price.mark!.left, ...seen.price.lines.map((l) => l.left));
    const row = seen.panel.right - seen.panel.left - 2 * PANEL_INSET;
    expect(start).toBeGreaterThanOrEqual(seen.panel.left + PANEL_INSET + row * 0.38 - 0.5);
    expect(seen.name.right).toBeLessThanOrEqual(start);
    for (const line of seen.nameLines) for (const word of line.split(" ")) expect(name.split(" ")).toContain(word);
  });

  describe("beside the prices of items on Polygon", () => {
    beforeAll(async () => {
      await pickNetwork("Polygon");
      await until(btn("Void Cloak"));
      await until(`[...${APP}.querySelectorAll('article')].some((a) => a.textContent.includes('999.99K'))`);
    }, 60_000);

    it.each([
      ["Void Cloak", "Price unavailable"],
      ["Grand Crown", "888.88K Was 999.99K"],
    ])("keeps %s's %s on one line in the item panel, beside the item's name", async (name, text) => {
      const seen = await pricePanel(name);
      expect(seen.text).toBe(text);
      // one line of the price's 24px at 1.25
      expect(seen.price.bottom - seen.price.top).toBeLessThan(45);
      expect(seen.price.right).toBeLessThanOrEqual(seen.panel.right - PANEL_INSET + 0.5);
      expect(seen.name.right).toBeLessThanOrEqual(seen.price.left);
      for (const line of seen.nameLines) for (const word of line.split(" ")) expect(name.split(" ")).toContain(word);
    });
  });

  describe("on NAMEs resold", () => {
    beforeAll(async () => {
      await inPage(`[...${APP}.querySelectorAll('[role=tab]')].find((t) => t.textContent === 'Names').click()`);
      await until(`[...${APP}.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Resale name')`);
      await inPage(`[...${APP}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Resale name').click()`);
      await until(`[...${APP}.querySelectorAll('button[aria-label$=".dcl.eth"]')].length === 3`);
    }, 60_000);

    it("under 0.01 goes on over more lines inside its card, clear of the cards beside it", async () => {
      const { card: c, price, others } = await nameCard("penny");
      expect(price.text).toBe(ONE_WEI);
      expect(price.lines.length).toBeGreaterThan(1);
      expectWithin(price, 16, c.left + NAME_CARD_INSET, c.right - NAME_CARD_INSET);
      expect(others.length, "cards beside it").toBeGreaterThan(0);
      for (const left of others.filter((l) => l > c.left)) for (const line of price.lines) expect(line.right).toBeLessThan(left);
    });

    it.each([
      ["longcape", ROUNDED],
      ["mojito", ORDINARY],
    ])("shows two decimals at most on the card of %s, on one line", async (name, figure) => {
      const { card: c, price } = await nameCard(name);
      expect(price.text).toBe(figure);
      expect(price.lines).toHaveLength(1);
      expectWithin(price, 16, c.left + NAME_CARD_INSET, c.right - NAME_CARD_INSET);
    });
  });
});
