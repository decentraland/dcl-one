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
type Layout = { area: Box; card: Box; empty: Box; text: Box[]; covered: string[] };

const STATES = [
  { name: "the load error", failed: true, search: false, text: "Couldn't load your wearables" },
  { name: "an empty category", failed: false, search: false, text: "No items in this category" },
  { name: "a search with no results", failed: false, search: true, text: "meets this search criteria" },
];

async function show(modal: boolean, state: (typeof STATES)[number]) {
  await evaluate(`window.renderBackpack(${JSON.stringify({ modal, failed: state.failed })})`);
  if (state.search) {
    await until(`document.querySelector('input[placeholder="Search"]')`);
    await evaluate(`document.querySelector('input[placeholder="Search"]').focus()`);
    await page.send("Input.insertText", { text: "zzqq" });
  }
  await until(`document.querySelector('[aria-label=Catalog]')?.textContent.includes(${JSON.stringify(state.text)})`);
}

/** The catalogue's grid area, the card around it, every line of text the empty state draws, and the empty state's
 *  controls that something else covers at their centre. The breadcrumb above the empty state is left out: it starts
 *  at the grid's left edge, not centred. */
const layout = () =>
  evaluate<Layout>(`(() => {
    const area = document.querySelector('[aria-label=Catalog]');
    const card = area.closest('.' + window.backpackCardClass);
    const empty = area.querySelector('.' + window.backpackEmptyClass);
    const box = (r) => ({ left: r.left, right: r.right });
    const walker = document.createTreeWalker(empty, NodeFilter.SHOW_TEXT);
    const text = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) text.push(box(r));
    }
    const covered = [...empty.querySelectorAll('a, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !el.contains(hit);
    }).map((el) => el.textContent.trim());
    return { area: box(area.getBoundingClientRect()), card: box(card.getBoundingClientRect()), empty: box(empty.getBoundingClientRect()), text, covered };
  })()`);

describe.each([
  { where: "in the modal over the lobby", modal: true },
  { where: "on the in-world page", modal: false },
])("the Backpack's empty states $where", ({ modal }) => {
  it.each(STATES)("draws $name inside the card, centred beside the categories", async (state) => {
    await show(modal, state);
    const { area, card, empty, text, covered } = await layout();
    expect(text.length).toBeGreaterThan(0);
    // In the modal the empty state spans the grid's left edge to the card's right edge; on the in-world page, with no
    // detail column beside an empty grid, the design centres it over the grid and that column, inside the card.
    expect(empty.left).toBeGreaterThanOrEqual(modal ? area.left : card.left);
    expect(empty.right).toBeLessThanOrEqual(card.right);
    for (const line of text) {
      expect(line.left).toBeGreaterThanOrEqual(area.left);
      expect(line.right).toBeLessThanOrEqual(card.right);
    }
    const left = Math.min(...text.map((line) => line.left));
    const right = Math.max(...text.map((line) => line.right));
    expect(Math.abs((left + right) / 2 - (empty.left + empty.right) / 2)).toBeLessThanOrEqual(1);
    expect(covered).toEqual([]);
  });
});

// Where the HUD runs the in-world Shop, the Backpack's Shop and claim-a-NAME controls open it, and are drawn as on a
// host that opens the web.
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
  const explore = `[...document.querySelectorAll('[aria-label=Catalog] button')].find((el) => el.textContent.trim() === 'Explore the Shop')`;

  it("draws an empty category's Explore the Shop button as on a host without it", async () => {
    await show(true, EMPTY);
    await until(explore);
    await evaluate(`${explore}.setAttribute('data-test-explore', '')`);
    const web = await drawn("[data-test-explore]", true);
    await evaluate(`window.renderBackpack({ modal: true, failed: false, inWorldShop: true })`);
    await until(explore);
    await evaluate(`${explore}.setAttribute('data-test-explore', '')`);
    const inWorld = await drawn("[data-test-explore]", true);
    expect(inWorld.tag).toBe("BUTTON");
    expect(inWorld.style).toEqual(web.style);
    expect(inWorld.box).toEqual(web.box);
  });

  it("draws the outfits banner's GET A NAME button as its link", async () => {
    const outfits = `[...document.querySelectorAll('[role=tab]')].find((tab) => tab.textContent.trim() === 'Outfits')`;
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
    // This page loads the HUD's tokens without the foundations that name the face the kit's link takes, so the two
    // faces, and the widths they set, differ here; every other property is the kit's own.
    expect({ ...button.style, fontFamily: "" }).toEqual({ ...link.style, fontFamily: "" });
    expect({ top: button.box.top, height: button.box.height }).toEqual({ top: link.box.top, height: link.box.height });
  });
});
