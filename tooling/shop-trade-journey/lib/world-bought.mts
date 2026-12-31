import type { BrowserContext, Frame, Locator, Route } from "playwright-core";
import { guarded } from "./browser.mts";
import type { StepTools } from "./evidence.mts";
import { INDEXED_MS } from "./scenarios.mts";

/** How soon the Backpack has to show what was just bought, counted from the press on Go to backpack. */
export const SEEN_MS = 2_000;

/** On the disposable fork the server lists a purchase too soon to tell the two cards apart, so its list leaves it out this long. */
export const UNLISTED_MS = 5_000;

type Listed = { elements?: { urn?: unknown }[]; totalAmount?: unknown };

/** The server's list as it was before it knew of the item. */
export function withoutItem(list: Listed, contract: string, itemId: string): { list: Listed; left: number } {
  const key = ":collections-v2:" + contract.toLowerCase() + ":" + itemId;
  const isIt = (urn: unknown) => typeof urn === "string" && (urn.toLowerCase().endsWith(key) || urn.toLowerCase().includes(key + ":"));
  const elements = (list.elements ?? []).filter(e => !isIt(e.urn));
  const left = (list.elements ?? []).length - elements.length;
  return { list: left ? { ...list, elements, ...(typeof list.totalAmount === "number" ? { totalAmount: list.totalAmount - left } : {}) } : list, left };
}

/** Only on the fork: A's list of items leaves out the one being bought until `until()`. Every other answer is the server's own. */
export async function listsLate(context: Pick<BrowserContext, "route">, owner: string, item: { contract: string; itemId: string }, until: () => number, now = Date.now) {
  const seen: { answers: number; failed?: string } = { answers: 0 };
  const path = new RegExp("/explorer/" + owner + "/(wearables|emotes)$", "i");
  await context.route(url => path.test(url.pathname), guarded(async (route: Route) => {
    if (route.request().method() !== "GET" || now() >= until()) return route.continue();
    const response = await route.fetch();
    if (!response.ok()) {
      seen.failed = "HTTP " + response.status();
      return route.fulfill({ response });
    }
    const { list } = withoutItem(await response.json() as Listed, item.contract, item.itemId);
    seen.answers++;
    await route.fulfill({ response, json: list });
  }));
  return seen;
}

/** Why the run can't judge the Backpack: the fork's server never gave it a list to read. Nothing to do with the Shop. */
export function noList(seen: { answers: number; failed?: string } | undefined) {
  if (!seen || seen.answers) return;
  return "The test itself failed. " + (seen.failed ? "The local server answered " + seen.failed + " when the Backpack asked for A's items" :
    "It didn't see the Backpack ask for A's items, so it couldn't keep the purchase off the list");
}

export type BoughtCard = { isNew: boolean; action: boolean };

/** What the item's card says. The card holds its action's text even while no pointer is over it. */
export function boughtCard(words: string): BoughtCard {
  return { isNew: /NEW/.test(words), action: /EQUIP/.test(words) };
}

const seconds = (ms: number) => (ms / 1000).toFixed(1) + " s";

/** The first moment at which the card is as it should be, or why it wasn't. `owned`: A had a copy before, so the card was there. */
export function judge(card: BoughtCard | undefined, owned: boolean, ms: number) {
  if (!card) return ms >= SEEN_MS ? "the Backpack didn't show the item within " + seconds(SEEN_MS) : undefined;
  if (!card.isNew) return ms >= SEEN_MS ? "the item wasn't marked NEW within " + seconds(SEEN_MS) : undefined;
  if (!owned && card.action) return "the item was already listed by the server when it first showed, so this run can't tell whether it shows at once";
  return "seen" as const;
}

/** Without searching or changing the order: what was just bought is on the page that Go to backpack opens. A base emote can
 * have the same name, and its card has no rarity of its own. */
export function boughtTile(hud: Frame, name: string): Locator {
  return hud.getByRole("dialog", { name: /^Backpack$/i }).getByRole("button", { name, exact: true })
    .and(hud.locator('button[data-rarity]:not([data-rarity="base"])[aria-pressed]'));
}

/** Presses Go to backpack and times the bought item's card, first as a purchase and then as an item that can be used. */
export async function seesBought(s: Pick<StepTools, "wait" | "note" | "shot">, tile: Locator, press: () => Promise<void>, o: { owned: boolean; guard: () => void; unjudged?: () => string | undefined }, now = Date.now) {
  await press();
  const pressed = now();
  const read = async () => await tile.count() ? boughtCard(await tile.first().textContent({ timeout: 1_000 }) ?? "") : undefined;
  let problem: string | undefined, shown = 0;
  for (;;) {
    o.guard();
    const card = await read().catch(() => undefined), ms = now() - pressed, verdict = judge(card, o.owned, ms);
    if (verdict === "seen") { shown = ms; break; }
    if (verdict) { problem = verdict; break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await s.shot("The Backpack right after the purchase");
  if (!problem) s.note("Marked NEW " + seconds(shown) + " after Go to backpack");
  await s.wait("the server to list the bought item", async () => {
    o.guard();
    const card = await read().catch(() => undefined);
    return card?.action || undefined;
  }, INDEXED_MS).catch((error: unknown) => {
    const why = o.unjudged?.();
    throw why ? new Error(why) : problem ? new Error(problem + ". It never offered Equip either") : error;
  });
  const listed = now() - pressed;
  s.note("Equip offered " + seconds(listed) + " after Go to backpack");
  if (problem) throw new Error(o.unjudged?.() ?? problem);
  return "NEW after " + seconds(shown) + ", Equip after " + seconds(listed);
}
