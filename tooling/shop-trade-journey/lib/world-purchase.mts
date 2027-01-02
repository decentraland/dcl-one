import { waitUntil } from "../../../library/async/index.ts";
import type { Frame, Locator, Response } from "playwright-core";
import { lobby, visibleItems } from "./cases-world.mts";
import { cents, centsOf, CREDIT, type Cents } from "./credits.mts";
import { Waiting } from "./evidence.mts";
import { PAGE_MS, type Person, type Scenario } from "./scenarios.mts";
import { pictured } from "./world-search.mts";
import { openQuote, pickOnly, worldDialog } from "./world-choice.mts";
import { cardFor, checkPurchase, proveBlock, sameCredits, worldGuard, type Card, type Row } from "./world-guard.mts";

const wait = { timeout: PAGE_MS };
const shop = (hud: Frame) => hud.getByRole("dialog", { name: /^Shop$/i });
const credits = /^[1-9][\d,]* Credits$/;
type Kind = "wearable" | "emote";

export function catalogueOf(a: Person, sites: string) {
  const rows = new Map<string, Row>();
  const pending = new Set<Promise<void>>();
  function observe(r: Response) {
    if (r.url().split("?")[0] !== sites + "/shop-api/v3/catalog/unified" || !r.ok()) return;
    const task = r.json().then(({ data }: { data: Row[] }) => {
      for (const row of data) rows.set([row.chainId, row.contractAddress, row.itemId, row.listingType, row.tradeId].join("/"), row);
    }).catch(() => {}).finally(() => pending.delete(task));
    pending.add(task);
  }
  a.page.on("response", observe);
  return async () => {
    await Promise.all(pending);
    return [...rows.values()];
  };
}

export async function openSection(hud: Frame, kind: Kind) {
  await hud.getByRole("button", { name: /^Shop$/i }).click(wait);
  const tab = shop(hud).getByRole("tab", { name: kind === "wearable" ? "Wearables" : "Emotes", exact: true });
  await tab.click(wait);
  await tab.and(hud.locator('[aria-selected="true"]')).waitFor(wait);
  await visibleItems(shop(hud), true);
}

type Choice = boolean | "fallback";
const costIn = (title: string) => Number(title.split(" ")[0]!.replaceAll(",", ""));
/** The positions of these prices, the lowest first. One that is missing goes last. */
export const cheapestFirst = (titles: readonly (string | null)[]) => {
  const costs = titles.map(t => t ? costIn(t) : Infinity);
  return [...costs.keys()].sort((a, b) => costs[a] === costs[b] ? a - b : costs[a]! - costs[b]!);
};

export async function selectItem(hud: Frame, sites: string, rows: () => Promise<Row[]>, kind: Kind, usable: (price: number) => boolean, accept: (card: Card) => Choice | Promise<Choice> = () => true, cheapest = false) {
  const grid = shop(hud).locator('div[aria-busy="false"] > article[data-rarity]:visible');
  const empty = shop(hud).getByText(/^(Nothing on sale right now|No matches found)$/i);
  await grid.first().or(empty).first().waitFor(wait);
  const listings = await rows();
  if (await empty.isVisible()) throw new Waiting("No " + kind + " is on sale in the Shop");
  const cards = grid.filter({ has: hud.getByTitle(credits) });
  let selected: { select: Locator; card: Card; price: string } | undefined;
  const tiles = await cards.all();
  const order = cheapest ? cheapestFirst(await Promise.all(tiles.map(t => t.getByTitle(credits).last().getAttribute("title")))) : tiles.keys();
  for (const at of order) {
    const tile = tiles[at]!;
    const select = tile.locator("button[aria-describedby][aria-pressed]");
    const name = (await select.textContent(wait))?.trim();
    const price = await tile.getByTitle(credits).last().getAttribute("title");
    if (!name || !price) continue;
    const cost = costIn(price);
    if (!usable(cost)) continue;
    const image = await tile.evaluate(el => el.querySelector('img[loading="lazy"]')?.getAttribute("src") ?? "");
    const matches = pictured(listings.filter(r => r.category === kind && r.name === name && r.priceCredits === cost), image);
    if (matches.length !== 1) continue;
    const card = await cardFor(sites, matches[0]!);
    if (!card) continue;
    const choice = await accept(card);
    if (!choice) continue;
    if (choice === "fallback") {
      selected ??= { select, card, price };
      continue;
    }
    selected = { select, card, price };
    break;
  }
  if (selected) {
    const { select, card, price } = selected;
    const { name } = card;
    if ((await select.textContent(wait))?.trim() !== name) throw new Error("The card changed before selection");
    await select.click(wait);
    const panel = shop(hud).locator("aside").filter({ has: hud.getByTitle(name, { exact: true }) });
    await panel.getByTitle(price, { exact: true }).first().waitFor(wait);
    await panel.getByRole("button", { name: /^Buy item$/i }).waitFor(wait);
    return { card, panel, price };
  }
  if (!listings.some(r => r.category === kind)) throw new Error("No matching catalogue response for the visible " + kind + " cards");
  throw new Waiting("A needs an available " + kind + " at the required Credits price, identifiable by its card");
}

export async function chooseCredits(a: Person, sites: string, panel: Locator, card: Card, price: string) {
  return reviewCredits(a, await openQuote(a, sites, panel, card), card, price);
}

export async function reviewCredits(a: Person, title: string, card: Card, price: string) {
  const view = worldDialog(a);
  await view.getByTitle(card.name, { exact: true }).locator("xpath=../..").getByTitle(price, { exact: true }).waitFor(wait);
  if (title === "Choose your payment method") {
    await pickOnly(view, "Credits");
    return "Credits and Polygon MANA offered. A selected Credits";
  }
  if (!/^Buy item$/i.test(title)) throw new Error("The purchase opened at “" + title + "”");
  await view.getByRole("button", { name: /^Buy item$/i }).waitFor(wait);
  return "The Shop offered Credits alone";
}

type Guard = Awaited<ReturnType<typeof worldGuard>>;
export async function reachWallet(a: Person, guard: Guard, card: Card) {
  const wallet = a.wallet;
  const before = wallet.wanted.length;
  const capture = wallet.onAsked;
  let shown = false;
  wallet.onAsked = async what => {
    const heading = worldDialog(a).getByRole("heading", { name: /^Confirm in your wallet$/i });
    shown = await heading.waitFor({ timeout: 5000 }).then(() => true, () => false);
    await capture?.(what);
  };
  guard.stage(card);
  const view = worldDialog(a);
  const button = view.getByRole("button", { name: /^Buy item$/i });
  await button.and(a.page.locator(':enabled:not([aria-disabled="true"])')).waitFor(wait);
  await button.click(wait);
  const answer = () => wallet.wanted[before];
  try {
    await waitUntil(async () => {
      if (a.cut.length) throw new Error(a.cut.join(", "));
      if (answer()) return true;
      if (await view.getByRole("heading", { name: /Oops|Insufficient Funds|Authorize MANA/i }).isVisible())
        throw new Error(await view.innerText());
      return undefined;
    }, { timeoutMs: PAGE_MS, initialDelayMs: 100, maxDelayMs: 500, description: "the wallet request" });
  } finally {
    await answer()?.answered;
    if (capture) wallet.onAsked = capture;
  }
  if (!shown || wallet.wanted.length !== before + 1) throw new Error("Expected Confirm in your wallet and exactly one request");
}

function purchase(kind: Kind): Scenario {
  const id = kind === "wearable" ? "IW-04" : "IW-05";
  const item = kind === "wearable" ? "a wearable" : "an emote";
  return {
    id, uc: id, title: "Buy " + item + " with Credits in the world",
    inWorld: true, unfilmed: true, roles: { a: "reviews a purchase with Credits" },
    steps({ a, sites }) {
      let before!: Cents, guard!: Guard, chosen!: Awaited<ReturnType<typeof selectItem>>;
      let hud!: Frame, rows!: ReturnType<typeof catalogueOf>, checked = false, why = "";
      const balance = () => centsOf(a.key, a.address, sites);
      return [{
        name: "A checks the server balance and opens the Shop with Credits writes blocked in both frames", part: "given", actor: "A", async run(s) {
          before = await balance();
          if (before.free < CREDIT) throw new Waiting("A needs Credits for this purchase");
          guard = await worldGuard(a, sites);
          rows = catalogueOf(a, sites);
          hud = await lobby(a, sites, s);
          await proveBlock(a.page.mainFrame());
          await proveBlock(hud);
          await openSection(hud, kind);
          return before.free / CREDIT + " Credits free, " + before.held / CREDIT + " held";
        },
      }, {
        name: "A opens " + item + " within the Credits balance", part: "when", actor: "A", async run() {
          chosen = await selectItem(hud, sites, rows, kind, n => cents(n) <= before.free);
          return chosen.card.name + " for " + chosen.price;
        },
      }, {
        name: "Buy item shows the same item and price. A chooses Credits if both methods are offered", part: "then", actor: "A", async run() {
          return chooseCredits(a, sites, chosen.panel, chosen.card, chosen.price);
        },
      }, {
        name: "A presses Buy item. Only A's page sees its Credits reserved. The wallet declines and the server balance and holds stay the same",
        part: "then", actor: "A",
        stops(asked) {
          const detail = checkPurchase(asked, a.address, chosen.card);
          if (!checked) throw new Error(why || "Could not confirm the wallet screen, one simulated reservation, its release and unchanged server balance");
          return detail + ". The Credits balance and holds stayed the same";
        },
        async run() {
          try {
            await reachWallet(a, guard, chosen.card);
            await waitUntil(async () => guard.releases === 1 || undefined,
              { timeoutMs: 10_000, initialDelayMs: 100, maxDelayMs: 500, description: "release of the simulated reservation" });
            checked = guard.reservations === 1 && !a.wallet.bound.length && !a.wallet.submissions && !a.relayed.length;
          } catch (error) {
            why = (error as Error).message;
            throw error;
          } finally {
            try { sameCredits(before, await balance()); }
            catch (error) {
              checked = false;
              why = (error as Error).message;
              throw error;
            }
          }
        },
      }];
    },
  };
}

export const WORLD_PURCHASES = [purchase("wearable"), purchase("emote")];
