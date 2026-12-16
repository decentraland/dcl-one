// @vitest-environment node
// The Backpack's empty and error states sit between the category column and the card's right edge, in the modal
// over the lobby (a card with no detail column) as on the in-world page. jsdom has no layout, so this drives Chrome
// or Chromium.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../../../../sites/src/features/test-utils/browser/harness";

// Served from this package, with its Vitest aliases (@hud-host is this host).
const page = browserPage("/test/browser/backpackEmptyState.tsx", {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  config: fileURLToPath(new URL("../../vitest.config.ts", import.meta.url)),
  aliases: true,
  dedupe: ["viem"],
  prebundle: ["react/jsx-runtime", "viem"],
});
const { evaluate, until } = page;
beforeAll(async () => {
  await page.open();
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await until("window.renderBackpack");
}, 120_000);
afterAll(page.close);

type Box = { left: number; right: number };
type Layout = { area: Box; card: Box; text: Box[]; covered: string[] };

const STATES = [
  { name: "the load error", failed: true, search: false, text: "Couldn't load your wearables" },
  { name: "an empty category", failed: false, search: false, text: "There are no items in this category." },
  { name: "a search with no results", failed: false, search: true, text: "meets this category or search criteria" },
];

async function show(modal: boolean, state: (typeof STATES)[number]) {
  await evaluate(`window.renderBackpack(${JSON.stringify({ modal, failed: state.failed })})`);
  if (state.search) {
    await until(`document.querySelector('input[placeholder="Search item"]')`);
    await evaluate(`document.querySelector('input[placeholder="Search item"]').focus()`);
    await page.send("Input.insertText", { text: "zzqq" });
  }
  await until(`document.querySelector('[aria-label=Catalog]')?.textContent.includes(${JSON.stringify(state.text)})`);
}

/** The catalogue's grid area, the card around it, every line of text the empty state draws, and the empty state's
 *  controls that something else covers at their centre. */
const layout = () =>
  evaluate<Layout>(`(() => {
    const area = document.querySelector('[aria-label=Catalog]');
    const card = area.closest('.' + window.backpackCardClass);
    const box = (r) => ({ left: r.left, right: r.right });
    const walker = document.createTreeWalker(area, NodeFilter.SHOW_TEXT);
    const text = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) text.push(box(r));
    }
    const covered = [...area.querySelectorAll('a, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !el.contains(hit);
    }).map((el) => el.textContent.trim());
    return { area: box(area.getBoundingClientRect()), card: box(card.getBoundingClientRect()), text, covered };
  })()`);

describe.each([
  { where: "in the modal over the lobby", modal: true },
  { where: "on the in-world page", modal: false },
])("the Backpack's empty states $where", ({ modal }) => {
  it.each(STATES)("draws $name inside the card, centred beside the categories", async (state) => {
    await show(modal, state);
    const { area, card, text, covered } = await layout();
    expect(text.length).toBeGreaterThan(0);
    for (const line of text) {
      expect(line.left).toBeGreaterThanOrEqual(area.left);
      expect(line.right).toBeLessThanOrEqual(card.right);
    }
    const left = Math.min(...text.map((line) => line.left));
    const right = Math.max(...text.map((line) => line.right));
    expect(Math.abs((left + right) / 2 - (area.left + card.right) / 2)).toBeLessThanOrEqual(1);
    expect(covered).toEqual([]);
  });
});

// Where the HUD runs the in-world Shop, the Backpack's Shop and claim-a-NAME links are the kit's buttons, which open
// it; they are drawn as the links to the web are.
type Drawn = { tag: string; box: { top: number; height: number; left?: number; width?: number }; style: Record<string, string> };
const STYLE = ["color", "backgroundImage", "backgroundColor", "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "textTransform", "textDecorationLine", "borderTopWidth", "borderTopLeftRadius", "paddingTop", "paddingLeft", "cursor"];

const drawn = (selector: string, whole: boolean) =>
  evaluate<Drawn>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const r = el.getBoundingClientRect();
    const computed = getComputedStyle(el);
    const style = Object.fromEntries(${JSON.stringify(STYLE)}.map((name) => [name, computed[name]]));
    const box = ${whole} ? { top: r.top, height: r.height, left: r.left, width: r.width } : { top: r.top, height: r.height };
    return { tag: el.tagName, box, style };
  })()`);

describe("the Backpack's links on a host with the in-world Shop", () => {
  const EMPTY = STATES[1];
  // This page loads the HUD's tokens without the foundations they name: the two colours these links take are set here.
  beforeAll(() => evaluate(`(document.documentElement.style.setProperty('--brand', 'rgb(255, 45, 85)'), document.documentElement.style.setProperty('--text', 'rgb(252, 252, 252)'), null)`));

  it("draws an empty category's Shop button as the Marketplace link", async () => {
    const control = "[aria-label=Catalog] p :is(a, button)";
    await show(true, EMPTY);
    const link = await drawn(control, false);
    await evaluate(`window.renderBackpack({ modal: true, failed: false, inWorldShop: true })`);
    await until(`document.querySelector(${JSON.stringify(control)})?.tagName === 'BUTTON'`);
    const button = await drawn(control, false);
    expect(link.tag).toBe("A");
    expect(button.style.color).toBe("rgb(255, 45, 85)");
    // its corners only round the focus ring: it has no fill
    expect({ ...button.style, borderTopLeftRadius: "" }).toEqual({ ...link.style, borderTopLeftRadius: "" });
    expect(button.box).toEqual(link.box);
  });

  it("draws the outfits banner's GET A NAME button as its link", async () => {
    const outfits = `[...document.querySelectorAll('[role=tab]')].find((tab) => tab.textContent.trim() === 'Saved Outfits')`;
    const cta = (tag: string) => `[...document.querySelectorAll(${JSON.stringify(tag)})].find((el) => el.textContent.trim() === 'GET A NAME')`;
    const mark = async (tag: string) => {
      await until(outfits);
      await evaluate(`${outfits}.click()`);
      await until(cta(tag));
      await evaluate(`${cta(tag)}.setAttribute('data-test-cta', '')`);
      return drawn("[data-test-cta]", true);
    };
    await evaluate(`window.renderBackpack({ modal: false, failed: false })`);
    const link = await mark("a");
    await evaluate(`window.renderBackpack({ modal: false, failed: false, inWorldShop: true })`);
    const button = await mark("button");
    expect(button.style.color).toBe("rgb(252, 252, 252)");
    expect(button.style.backgroundImage).toContain("linear-gradient");
    expect(button.style).toEqual(link.style);
    expect(button.box).toEqual(link.box);
  });
});

