import { readJson } from "./response.mts";
import type { Locator, Response } from "playwright-core";
import { PAGE_MS, type Person } from "./scenarios.mts";
import type { Item } from "./shop.mts";

type Target = Item & { name: string };
type Row = { name: string; contractAddress: string; itemId: string; rarity: string; priceCredits?: number | null; isOnSale?: boolean; creator: string };
export type Result = { name: string; rarity: string; credits: number; creator: string; image: string };
const control = "button[aria-describedby][aria-pressed]";
const wait = { timeout: PAGE_MS };

function picture(image: string) {
  try {
    const path = decodeURIComponent(new URL(image, "https://shop.example").pathname).toLowerCase();
    return path.match(/(?:^|\/)urn:decentraland:(?:amoy|matic|polygon):collections-v2:([^/:]+):(\d+)(?:\/|$)/);
  } catch { return null; }
}

export function pictureItem(image: string, item: Item) {
  const match = picture(image);
  return match?.[1] === item.contract.toLowerCase() && match[2] === item.itemId;
}

const same = (name: string, item: Target) => name.toLowerCase() === item.name.toLowerCase();
const wanted = (row: Row, item: Target) => row.contractAddress.toLowerCase() === item.contract.toLowerCase() &&
  String(row.itemId) === item.itemId && same(row.name, item);

export function pictured<T extends { contractAddress: string; itemId: string }>(rows: T[], image: string) {
  return picture(image) ? rows.filter(r => pictureItem(image, { contract: r.contractAddress, itemId: r.itemId })) : rows;
}

export function resultIndex(tiles: Result[], rows: Row[], item: Target, creators: string[]) {
  const direct = tiles.flatMap((tile, i) => same(tile.name, item) && pictureItem(tile.image, item) ? [i] : []);
  if (direct.length > 1) throw new Error("Two cards show the same collection and item");
  if (direct.length) return direct[0]!;
  if (tiles.length !== rows.length || rows.filter(row => wanted(row, item)).length !== 1) return -1;
  const i = rows.findIndex(row => wanted(row, item));
  const tile = tiles[i]!, row = rows[i]!;
  const price = row.priceCredits ? tile.credits === row.priceCredits : Number.isNaN(tile.credits);
  return !picture(tile.image) && same(tile.name, item) && tile.rarity === row.rarity.toLowerCase() &&
    price && creators.some(c => c && c.toLowerCase() === tile.creator.toLowerCase()) ? i : -1;
}

export async function creatorLabels(sites: string, creator: string) {
  const labels: string[] = [];
  const response = await fetch(sites + "/shop-api/v1/profiles/faces", { method: "POST", redirect: "error",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [creator] }), signal: AbortSignal.timeout(8000) });
  const profiles = await readJson(response, "The creator profile request failed") as { avatars?: { name?: string; ethAddress?: string }[] }[];
  for (const profile of profiles) for (const avatar of profile.avatars ?? [])
    if (avatar.name && avatar.ethAddress?.toLowerCase() === creator.toLowerCase()) labels.push(avatar.name);
  return labels;
}

class MissingResult extends Error {}
export const missingResult = (name: string) => new MissingResult("No card for the expected collection and item among the results for " + name);
export const absentResult = (e: unknown) => e instanceof MissingResult;

export function searchOffset(url: string, sites: string, name: string) {
  const u = new URL(url);
  if (u.origin !== sites || !["/shop-api/v3/catalog/items", "/shop-api/v3/catalog/unified"].includes(u.pathname) ||
      u.searchParams.get("search")?.toLowerCase() !== name.toLowerCase()) return;
  return Number(u.searchParams.get("skip"));
}

export async function settleResult(item: Target, read: () => Promise<{ tiles: Result[]; rows: Row[] }>,
    labels: (creator: string) => Promise<string[]>, ms: number) {
  const end = Date.now() + ms;
  const creators = new Map<string, string[]>();
  let mismatch = false;
  do {
    const { tiles, rows } = await read();
    const target = rows.find(row => wanted(row, item));
    const direct = resultIndex(tiles, [], item, []);
    if (direct >= 0) return direct;
    if (target) {
      mismatch = true;
      const creator = target.creator;
      const short = creator.slice(0, 6) + "…" + creator.slice(-4);
      let found = resultIndex(tiles, rows, item, [short]);
      if (found < 0 && !creators.has(creator)) creators.set(creator, await labels(creator));
      if (found < 0) found = resultIndex(tiles, rows, item, creators.get(creator)!);
      if (found >= 0) return found;
    } else if (tiles.length && tiles.length === rows.length && !tiles.some(t => same(t.name, item))) return -1;
    if (Date.now() >= end) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (true);
  if (mismatch) throw new Error("The result for " + item.name + " disagrees with its picture, rarity, price or creator");
  return -1;
}

export async function searchItem(a: Person, sites: string, shop: Locator, item: Target) {
  const pages = new Map<number, Row[]>();
  const observe = (response: Response) => {
    const skip = searchOffset(response.url(), sites, item.name);
    if (!response.ok() || skip === undefined) return;
    void response.json().then(({ data }) => {
      if (Array.isArray(data)) pages.set(skip, data);
    }).catch(() => {});
  };
  a.page.on("response", observe);
  try {
    const field = shop.getByPlaceholder("Search", { exact: true });
    await field.fill(item.name, wait);
    await field.press("Enter", wait);
    const heading = shop.getByText(/^Results for .+ \([\d,]+\)$/).filter({ hasText: item.name });
    const cards = shop.locator('div[aria-busy="false"] > article[data-rarity]');
    const next = shop.getByRole("button", { name: "Next page", exact: true });
    let offset = 0;
    for (let page = 1; ; page++) {
      await heading.waitFor(wait);
      const empty = shop.getByText("No matches found", { exact: true });
      await cards.first().or(empty).first().waitFor(wait);
      if (await empty.isVisible()) throw missingResult(item.name);
      const readTiles = () => cards.evaluateAll((list, selector) => list.map(card => ({
        name: card.querySelector(selector)?.textContent?.trim() ?? "",
        rarity: card.getAttribute("data-rarity") ?? "",
        image: card.querySelector('img[loading="lazy"]')?.getAttribute("src") ?? "",
        credits: Number([...card.querySelectorAll("[title]")].map(e => e.getAttribute("title")!).filter(t => /^[\d,]+ Credits$/.test(t)).at(-1)?.replace(/[^\d]/g, "")),
        creator: card.querySelector(selector)?.parentElement?.nextElementSibling?.lastElementChild?.textContent?.trim() ?? "",
      })), control);
      const found = await settleResult(item, async () => ({ tiles: await readTiles(), rows: pages.get(offset) ?? [] }),
        creator => creatorLabels(sites, creator), PAGE_MS);
      if (found >= 0) return cards.nth(found).locator(control);
      const tiles = await readTiles();
      const count = Number((await heading.innerText()).match(/\(([\d,]+)\)$/)?.[1]?.replaceAll(",", ""));
      if (!(offset + tiles.length < count) || !await next.isVisible() || !await next.isEnabled()) break;
      offset += tiles.length;
      await next.click(wait);
      await shop.locator('button[aria-current="page"]').filter({ hasText: new RegExp("^" + (page + 1) + "$") }).waitFor(wait);
    }
    throw missingResult(item.name);
  } finally { a.page.off("response", observe); }
}
