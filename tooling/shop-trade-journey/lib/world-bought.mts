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

/** One read of A's list: when it was asked for and answered, and whether the server's answer had the item. `failed`: the answer was no list. */
export type Read = { list: string; from: number; to: number; had: boolean; hidden: boolean; failed?: string };

/** Only on the fork: A's list of items leaves out the one being bought until `until()`. Every other answer is the server's own.
 * It keeps when each read was made and what the server knew by then. */
export async function listsLate(context: Pick<BrowserContext, "route">, owner: string, item: { contract: string; itemId: string }, until: () => number, now = Date.now) {
  const seen: { answers: number; failed?: string; reads: Read[] } = { answers: 0, reads: [] };
  const path = new RegExp("/explorer/" + owner + "/(wearables|emotes)$", "i");
  await context.route(url => path.test(url.pathname), guarded(async (route: Route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.continue();
    const from = now(), hidden = from < until(), response = await route.fetch();
    const read = (had: boolean, failed?: string) => seen.reads.push({ list: path.exec(new URL(request.url()).pathname)![1]!.toLowerCase(), from, to: now(), had, hidden, ...(failed ? { failed } : {}) });
    if (!response.ok()) {
      const failed = "HTTP " + response.status();
      if (hidden) seen.failed = failed;
      await route.fulfill({ response });
      read(false, failed);
      return;
    }
    const { list, left } = withoutItem(await response.json() as Listed, item.contract, item.itemId);
    if (hidden) seen.answers++;
    await route.fulfill(hidden ? { response, json: list } : { response });
    read(left > 0);
  }));
  return seen;
}

/** The reads made since the press, for the report. */
export function readsSaid(reads: Read[], pressed: number) {
  const after = reads.filter(r => r.from >= pressed), at = (ms: number) => ((ms - pressed) / 1000).toFixed(1);
  return after.length ? "Lists the Backpack read after Go to backpack: " + after.map(r => r.list + " at " + at(r.from) + " s, answered at " + at(r.to) + " s " +
    (r.failed ? "with " + r.failed : !r.had ? "without the item" : r.hidden ? "with the item, which the test took out" : "with the item")).join("; ") : "The Backpack read no list after Go to backpack";
}

/** Why the run can't judge the Backpack: the fork's server never gave it a list to read. Nothing to do with the Shop. */
export function noList(seen: Pick<Awaited<ReturnType<typeof listsLate>>, "answers" | "failed"> | undefined) {
  if (!seen || seen.answers) return;
  return "The test itself failed. " + (seen.failed ? "The local server answered " + seen.failed + " when the Backpack asked for A's items" :
    "It didn't see the Backpack ask for A's items, so it couldn't keep the purchase off the list");
}

export type BoughtCard = { isNew: boolean; action: boolean };

/** What the item's card says. The card holds its action's text even while no pointer is over it. `busy`: the action is there
 * but still loading, so the item can't be used yet. */
export function boughtCard(words: string, busy = false): BoughtCard {
  return { isNew: /NEW/.test(words), action: /EQUIP/.test(words) && !busy };
}

/** How often the card is looked at. A wait's own pauses grow to seconds, which would be counted as the Shop's. */
const LOOK_MS = 50;

const seconds = (ms: number) => (ms / 1000).toFixed(1) + " s";

const LISTED = "the item was already listed by the server when it first showed, so this run can't tell whether it shows before that";

/** The first moment at which the card is as it should be, or why it wasn't. `owned`: A had a copy before, so the card was there. */
export function judge(card: BoughtCard | undefined, owned: boolean, ms: number) {
  if (!card) return ms >= SEEN_MS ? "the Backpack didn't show the item within " + seconds(SEEN_MS) : undefined;
  if (!card.isNew) return ms >= SEEN_MS ? "the item wasn't marked NEW within " + seconds(SEEN_MS) : undefined;
  if (!owned && card.action) return LISTED;
  return "seen" as const;
}

/** Without searching or changing the order: what was just bought is on the page that Go to backpack opens. A base emote can
 * have the same name, and its card has no rarity of its own. */
export function boughtTile(hud: Frame, name: string): Locator {
  return hud.getByRole("dialog", { name: /^Backpack$/i }).getByRole("button", { name, exact: true })
    .and(hud.locator('button[data-rarity]:not([data-rarity="base"])[aria-pressed]'));
}

/** Presses Go to backpack and times the bought item's card, first as a purchase and then as an item that can be used.
 * `held`: the test keeps the item off the server's list, so a card that is already listed fails. On a deployed site the
 * server can be that fast, which is no fault of the Shop: the report says so and the run goes on. */
export async function seesBought(s: Pick<StepTools, "wait" | "note" | "shot">, tile: Locator, press: () => Promise<void>, o: { owned: boolean; held: boolean; guard: () => void; unjudged?: () => string | undefined },
  now = Date.now, pause = () => new Promise<unknown>(resolve => setTimeout(resolve, LOOK_MS))) {
  await press();
  const pressed = now();
  const read = async () => {
    if (!await tile.count()) return;
    // Both at one moment: the action can stop loading between two reads.
    const { words, busy } = await tile.first().evaluate(card => ({ words: card.textContent ?? "",
      busy: [...card.querySelectorAll('[aria-busy="true"]')].some(e => /EQUIP/.test(e.textContent ?? "")) }), undefined, { timeout: 1_000 });
    return boughtCard(words, busy);
  };
  let problem: string | undefined, shown = 0;
  for (;;) {
    o.guard();
    const card = await read().catch(() => undefined), ms = now() - pressed, verdict = judge(card, o.owned, ms);
    if (verdict === LISTED && !o.held) s.note(LISTED[0]!.toUpperCase() + LISTED.slice(1));
    if (verdict === "seen" || verdict === LISTED && !o.held) { shown = ms; break; }
    if (verdict) { problem = verdict; break; }
    await pause();
  }
  await s.shot("The Backpack right after the purchase");
  if (!problem) s.note("Marked NEW " + seconds(shown) + " after Go to backpack");
  await s.wait("the server to list the bought item", async () => {
    for (const end = now() + INDEXED_MS; now() < end; await pause()) {
      o.guard();
      if ((await read().catch(() => undefined))?.action) return true;
    }
    return undefined;
  }, INDEXED_MS).catch((error: unknown) => {
    const why = o.unjudged?.();
    throw why ? new Error(why) : problem ? new Error(problem + ". It never offered Equip either") : error;
  });
  const listed = now() - pressed;
  s.note("Equip offered " + seconds(listed) + " after Go to backpack");
  if (problem) throw new Error(o.unjudged?.() ?? problem);
  return "NEW after " + seconds(shown) + ", Equip after " + seconds(listed);
}
