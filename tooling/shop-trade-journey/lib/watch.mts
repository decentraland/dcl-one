import type { Locator, Page } from "playwright-core";
import { boughtText, buyingTabs, visitShelf } from "./buying-tab.mts";
import { formatEther, parseEther } from "viem";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MASKS, SEPOLIA_NAMES } from "./contracts.mts";
import type { Period } from "./stops.mts";
import type { StepTools } from "./evidence.mts";
import { lower, PAGE_MS, type Context, type Person, type Step } from "./scenarios.mts";
import { confirmedAt, itemUrl, shopApi, tokenRecord, type Item, type Token } from "./shop.mts";

/** `again`: a control that would send, or pay for, the same thing once more. A page can show it for an instant with what it read
 * before, as it loads: see `Sighting`. `leftover`: one that the Shop itself refuses before it asks the wallet. It is only late.
 * `fresh`: the page was opened again for this reading. */
type Reading = { ok: boolean; shown: string; again?: string | undefined; leftover?: string | undefined; fresh?: boolean; /** What is wrong on the page, to mark it in the picture. */ at?: Locator; /** `again` may not stay at all, not even for the seconds that a page takes to load. */ never?: boolean };
type Capture = Pick<StepTools, "note" | "shot">;
const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;
const clock = { now: Date.now, pause: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) };

/** How long the Shop can take to show what a transaction on Ethereum changed. The report says how late the page was. */
export const REMOVAL_MS = 5 * 60_000;
/** What a page takes to load, at most, when what it shows is no longer late. */
const LOAD_MS = 10_000;
const ETHEREUM = [SEPOLIA_MASKS, SEPOLIA_NAMES, SEPOLIA_LAND, SEPOLIA_ESTATES];
const onEthereum = (token: Token) => ETHEREUM.some((contract) => lower(token.contract) === contract);
/** How long a page that is loading can still offer the same thing again, from when it is first seen. */
export const OFFERED_MS = 5_000;
/** What may not show at all has to show for this long: a page that has just moved on can still draw the view before it. */
export const DRAWN_MS = 500;
/** When the server last answered the page about the token, and what. */
export type Answer = { at: number; what: string };
/** Follows such a control on one load of a page. What was seen is always told. `see` gives why the page fails, if it does: the
 * control is still there after five seconds, or came back after it had gone. */
export function sighting(label: string, since: number, note: (text: string) => void, answered: () => Answer | undefined = () => undefined, mostMs = OFFERED_MS) {
  let seen: { what: string; at: number; gone?: number } | undefined;
  const answer = (from: number) => {
    const last = answered();
    return last ? `. The server last answered about it (${last.what}) ${seconds(Math.abs(last.at - from))} ${last.at < from ? "before" : "after"} that` : "";
  };
  return {
    get open() { return !!seen && seen.gone === undefined; },
    fresh() {
      if (seen && seen.gone === undefined) note(`${label} offered “${seen.what}” until it was opened again`);
      seen = undefined;
    },
    see(what: string | undefined, now: number, never = false): string | undefined {
      if (!what) {
        if (!seen || seen.gone !== undefined) return;
        seen.gone = now;
        note(`${label} no longer offered “${seen.what}” ${seconds(now - seen.at)} after it was first seen${answer(seen.at)}`);
        return;
      }
      if (!seen) {
        seen = { what, at: now };
        note(`${label} offered “${what}” ${seconds(now - since)} after the confirmation`);
        return;
      }
      if (mostMs === Infinity) { delete seen.gone; return; }
      if (seen.gone !== undefined) return `${label} offers “${what}” again, ${seconds(now - seen.gone)} after it had gone${answer(seen.at)}`;
      if (never && now - seen.at >= DRAWN_MS) return `${label} offers “${what}”, which shouldn't be there any more${answer(now)}`;
      if (now - seen.at >= mostMs) return `${label} still offers “${what}” ${seconds(now - seen.at)} after it was first seen${answer(seen.at)}`;
    },
  };
}
type Lateness = { answered?: () => Answer | undefined; settleMs?: number; reloadEvery?: number; since?: number; settled?: (ms: number, watched: number) => void };
/** How a page is watched after a transaction on Ethereum changed it: up to five minutes from its confirmation in the window that
 * sent it. `said` always tells how long the page took. Nothing changes on Polygon, or when nothing was sent (`changed`).
 * `answered`: what the server last answered about the token, also for a page that is watched in another way. */
export function afterSending(page: Page, token: Token, changed: boolean, time = clock): { options: Lateness; said(): string | undefined; answered(): Answer | undefined } {
  let took: number | undefined, last: Answer | undefined;
  const answered = () => last;
  if (!onEthereum(token)) return { options: {}, said: () => undefined, answered };
  // Only the name of what was read: an address has no place in a note.
  page.on?.("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.includes("/shop-api/") && (url.search.includes(token.tokenId) || url.pathname.endsWith("/rentals-listings"))) last = { at: time.now(), what: /\/v\d+\/([a-z-]+)/.exec(url.pathname)?.[1] ?? "a read" };
  });
  if (!changed) return { options: {}, said: () => undefined, answered };
  return {
    answered,
    options: { answered, settleMs: REMOVAL_MS, reloadEvery: 30_000, since: confirmedAt.get(page) ?? time.now(),
      // A later view that shows it as it loads adds nothing to how late the Shop was: the test only came to it later.
      settled: (ms, watched) => void (took = took === undefined || watched > LOAD_MS ? Math.max(took ?? 0, ms) : took) },
    said: () => took === undefined ? undefined : took > PAGE_MS ? `Late: the page took ${seconds(took)} to show it` : `The page showed it ${seconds(took)} after the confirmation`,
  };
}

/** After a purchase on Ethereum, the page can say for some minutes that it was bought, and only then give its owner what it can do.
 * Meanwhile it must not sell the same token again. */
export async function optionsCome(page: { reload(options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown> }, read: () => Promise<{ buy: boolean; options: boolean; shown: string }>, s: Capture, start: number, time = clock, answered?: () => Answer | undefined): Promise<string> {
  const began = time.now();
  let loaded = began, last = "the page couldn't be read", came: number | undefined, there = false;
  const offered = sighting("the token's page", start, (text) => s.note(text), answered);
  const opened = () => { loaded = time.now(); offered.fresh(); };
  for (;;) {
    const seen = await read().catch(() => undefined);
    const took = time.now() - start;
    if (seen) last = seen.shown;
    const why = seen && offered.see(seen.buy ? "Buy" : undefined, time.now());
    if (why) {
      await s.shot("the token's page offering it again");
      throw new Error(`${why} — ${last}`);
    }
    // A page that can't be read any more still gets to the deadlines below.
    if (seen && offered.open) {
      await time.pause(100);
      continue;
    }
    // The test comes here a while after the purchase: what was there already says nothing about how late the page was.
    if (seen?.options && came !== undefined && there) return `The page already showed what its owner can do when the test came to look, ${seconds(came)} after the purchase`;
    if (seen?.options && came !== undefined) return came > PAGE_MS ? `Late: the page took ${seconds(came)} to show what its owner can do` : `The page showed what its owner can do in ${seconds(came)}`;
    if (seen?.options && took <= REMOVAL_MS) {
      s.note(`the owner's options came ${seconds(took)} after the purchase — ${last}`);
      await s.shot("the token's page with what its owner can do");
      // They must still be there once the page is opened again.
      came = took;
      there = took > PAGE_MS && time.now() - began <= LOAD_MS;
      await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
      opened();
      continue;
    }
    if (came !== undefined && time.now() - loaded >= PAGE_MS) throw new Error(`the owner's options were gone after a reload — ${last}`);
    if (came === undefined && took >= REMOVAL_MS) {
      await s.shot("the token's page after " + seconds(took));
      throw new Error(`the owner's options didn't come in ${seconds(REMOVAL_MS)} — ${last}`);
    }
    if (came === undefined && time.now() - loaded >= 30_000) {
      await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS }).catch(() => undefined);
      opened();
    }
    await time.pause(1000);
  }
}

/** A change during the watch gets the same time to settle as the first view. */
export async function observe(read: () => Promise<Reading>, s: Capture, label: string, watch: boolean, time = clock, settleMs = PAGE_MS, late: Pick<Lateness, "since" | "settled" | "answered"> = {}) {
  const start = time.now();
  let first: number | undefined;
  let wrong: number | undefined;
  let last = "";
  let since = start;
  const offered = sighting(label, late.since ?? start, (text) => s.note(text), late.answered);
  const stale = sighting(label, late.since ?? start, (text) => s.note(text), late.answered, Infinity);
  for (;;) {
    const { ok: fine, shown, again, leftover, fresh, at, never } = await read();
    const now = time.now();
    if (fresh) { offered.fresh(); stale.fresh(); }
    const before = offered.open || stale.open, why = offered.see(again, now, never);
    stale.see(leftover, now);
    // What may not show at all is pictured once it has stayed, so that no screen is there twice.
    if (why || (!never && !before && (offered.open || stale.open))) await s.shot(label + " offering it again", true, at);
    if (why) throw new Error(`${why} — ${shown}`);
    // From the confirmation until it first settles, with a minute at least. A later change gets the same minute as always.
    const until = late.since === undefined ? undefined : first === undefined ? Math.max(late.since + settleMs, start + PAGE_MS) : (wrong ?? now) + PAGE_MS;
    const ok = fine && !again && !leftover && (until === undefined || first !== undefined || now <= until);
    if (last !== shown) {
      if (last) s.note(`${label} at ${seconds(since - start)} — ${last} for ${seconds(now - since)}`);
      last = shown;
      since = now;
    }
    if (ok) {
      wrong = undefined;
      if (first === undefined) {
        first = now;
        s.note(`${label} settled in ${seconds(now - start)} — ${shown}`);
        late.settled?.(now - (late.since ?? start), now - start);
        if (now - start > PAGE_MS) s.note(`${label} was late: it took ${seconds(now - start)}`);
        await s.shot(label);
      }
      if (!watch || now - first >= 30_000) {
        if (watch) await s.shot(label + " at the end of the watch");
        if (shown.includes("You bought this") || label.includes("buying tab")) s.note(label + " ended with " + shown);
        return;
      }
    } else {
      wrong ??= now;
      if (until === undefined ? now - wrong >= settleMs : now >= until) {
        await s.shot(label + " after " + seconds(until === undefined ? settleMs : now - start), true, at);
        throw new Error(`${label} after ${seconds(now - start)} — ${shown}`);
      }
    }
    await time.pause(offered.open || stale.open ? 100 : 1000);
  }
}

/** Record both results even if the first view never settles. */
export async function watchAndReload(page: { reload(options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown> }, read: () => Promise<Reading>, s: Capture, label: string, time = clock, options: Lateness & { after?: (label: string) => Promise<void> } = {}) {
  const failures: string[] = [];
  for (const reload of [false, true]) {
    const what = label + (reload ? " after reloading" : " without reloading");
    try {
      let loaded = time.now(), open = true;
      const closed = { ok: false, shown: "the page couldn't be opened again" };
      const load = async () => {
        try {
          await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
          open = true;
        } catch (e) {
          if (!options.reloadEvery) throw e;
          // The next one can work: only the whole wait ends the watch. Until then, what is there was read before.
          open = false;
        }
        loaded = time.now();
      };
      if (reload) await load();
      // A page can keep what it read once, so a late one is opened again now and then, as a person would.
      let offeredAt: number | undefined;
      const again = async (): Promise<Reading> => {
        const seen: Reading = open ? await read() : closed;
        if (seen.again) offeredAt ??= time.now();
        // A page that just offered the same thing again is watched as it is, to see what becomes of it. One that still
        // offers it has to be judged before it is opened again.
        const watched = !!seen.again || offeredAt !== undefined && time.now() - offeredAt <= OFFERED_MS;
        if (!reload || !options.reloadEvery || seen.ok || watched || time.now() - loaded < options.reloadEvery) return seen;
        await load();
        offeredAt = undefined;
        return { ...(open ? await read().catch(() => closed) : closed), fresh: true };
      };
      await observe(again, s, what, !reload, time, options.settleMs, options);
      await options.after?.(what);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      s.note(why);
      failures.push(why);
    }
  }
  return failures;
}

/** The notice of a LAND's page that tells its owner at what price it is on sale, and for rent. */
const LISTING = "[data-land]";
/** What its owner can do with a LAND, on its page: nobody else has it. */
export const LAND_ACTIONS = "land-owner-actions";
/** Those terms, in words, while the LAND is on sale or for rent; "" when it is neither. */
export const landTerms = async (page: Page) => (await page.locator(`${LISTING}:visible`).allInnerTexts()).join(" ").replace(/\s+/g, " ").trim();
/** Off sale: without its price, which another notice can hide for a while, and with “Sell” back among what its owner can do. */
export const landOffSale = (terms: string, actions: string[]) => !landSalePrice(terms) && actions.some((action) => lower(action.trim()) === "sell");
export const landSalePrice = (terms: string) => /buy it for (\d[\d.,]*) MANA/i.exec(terms)?.[1] ?? "";

export type OwnerView = { view: "land" | "token"; ready: boolean; price: string; actions: string[]; notice?: string; buy?: boolean };
export function checkOwner({ view, ready, price, actions, notice, buy }: OwnerView, expected: string, email = false, purchase = false): Reading {
  const shown = [ready ? "" : "waiting for the item", notice, price ? `${price} MANA` : "no sale price", ...actions, buy ? "Buy" : ""].filter(Boolean).join(", ");
  if (notice || buy) return { shown, ok: purchase && ready && expected === "off" &&
    notice === boughtText && !price && !buy && !actions.length };
  const has = (word: string) => actions.some(action => view === "land" ? lower(action) === lower(word) : action === word);
  const none = (...words: string[]) => !words.some(has);
  const amount = price.replaceAll(",", "");
  const exact = expected !== "off" && expected !== "sold" && /^\d+(?:\.\d+)?$/.test(amount) && parseEther(amount) === parseEther(expected);
  let ok: boolean;
  if (expected === "sold") ok = !actions.length && !price;
  else if (view === "land") ok = expected === "off"
    ? !price && has("Sell") && none("Edit sale listing", "Remove sale listing")
    : exact && has(email ? "Remove sale listing" : "Edit sale listing") && none("Sell", email ? "Edit sale listing" : "Remove sale listing");
  else ok = expected === "off"
    ? !price && has("Transfer") && (has("Resell item") || has("Put on sale")) && none("Edit price", "Remove from sale")
    : exact && has("Edit price") && has("Remove from sale") && none("Transfer", "Resell item", "Put on sale");
  return { ok: ready && ok, shown };
}

const pathFor = (token: Token) => `/shop/token/${lower(token.contract)}/${token.tokenId}`;
const here = (page: Page) => lower(new URL(page.url()).pathname.replace(/\/$/, ""));

/** Read all visible buttons and the amount in one frame. */
async function ownerView(page: Page, token: Token, view: OwnerView["view"], purchase = false): Promise<OwnerView> {
  return page.evaluate(({ view, name, path, purchase, listing }) => {
    const visible = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
      .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden");
    const has = (selector: string) => visible(selector).length > 0;
    const actions: string[] = [];
    const add = (id: string, text: string) => { if (has(`[data-testid="${id}"]`)) actions.push(text); };
    let ready: boolean;
    let amount: string;
    if (view === "land") {
      const box = '[data-testid="land-owner-actions"]';
      actions.push(...visible(`${box} a, ${box} button`).map((el) => el.innerText.trim()));
      amount = '[data-testid="land-price"] .shop-landtoken__price-mana';
      ready = has(`${box}, [data-testid="land-not-for-sale"], [data-testid="land-price"]`);
    } else {
      add("owner-edit-price", "Edit price");
      add("owner-remove", "Remove from sale");
      add("owner-transfer", "Transfer");
      add("owner-resell", name ? "Put on sale" : "Resell item");
      amount = '[data-testid="owner-price"]';
      ready = has('[data-testid="manage-actions"], [data-testid="detail-not-for-sale"], [data-testid="cta-buy-now"], [data-testid="cta-buy"]');
    }
    const notice = purchase ? visible('[data-testid="token-bought"]').map(el => el.innerText.trim().replace(/\s+/g, " ")).join(" ") : "";
    const buy = purchase && has('[data-testid="land-buy"], [data-testid="cta-buy"], [data-testid="cta-buy-now"]');
    if (purchase && view === "token") amount += ', [data-testid="item-price"]:not([data-variant="none"])';
    if (purchase && view === "land") amount = '[data-testid="land-price"]';
    const marks = visible(amount);
    // Its owner reads a LAND's price in the notice that says it is on sale.
    const told = view === "land" ? visible(listing).flatMap((el) => /buy it for (\d[\d.,]*) MANA/i.exec(el.innerText)?.[1] ?? []) : [];
    const price = [...marks.map((el) => el.innerText.trim().match(/\d[\d.,]*/)?.[0] ?? "unreadable"), ...told].join(" and ");
    return { ready: (ready || !!notice) && location.pathname.toLowerCase().replace(/\/$/, "") === path, actions, price, view, notice, buy };
  }, { view, purchase, name: lower(token.contract) === SEPOLIA_NAMES, path: pathFor(token), listing: LISTING });
}

export async function closeResult(page: Page, id: string) {
  const result = page.getByTestId(id);
  const dialog = page.getByRole("dialog").filter({ has: result });
  const done = result.getByRole("button", { name: /^(Done|Continue shopping)$/i });
  if (await done.isVisible()) await done.click();
  else await dialog.getByRole("button", { name: /^Close( dialog)?$/i }).first().click({ timeout: PAGE_MS });
  await result.waitFor({ state: "hidden", timeout: PAGE_MS });
}

async function follow(page: Page, path: string, s: Capture, destination: string) {
  s.note("Followed the Shop's link to " + destination);
  await page.locator(`a[href="${path}" i]:visible`).first().click({ timeout: PAGE_MS });
  await page.waitForURL((url) => lower(url.pathname) === path, { timeout: PAGE_MS });
}

/** The bidder's row on the Made tab and the same offer on its token. */
export function bidderPage(x: Person, token: () => Token, price: string | null, time = clock): Step {
  return {
    name: `${x.name} checks the ${price ? price + " MANA offer" : "cancelled offer"} in My items and on the token without reloading and after reloading`,
    part: "then", actor: x.name, onFailure: "goes on",
    async run(s) {
      const { page } = x;
      const t = token();
      const path = pathFor(t);
      const late = afterSending(page, t, !price, time);
      const land = [SEPOLIA_LAND, SEPOLIA_ESTATES].some((contract) => lower(t.contract) === contract);
      const row = page.getByTestId("shop-bid-row").filter({ has: page.locator(`a[href="${path}" i]`) });
      const made = page.getByRole("tab", { name: /^Made/ });
      if (price || here(page) === path) {
        const dialog = page.getByRole("dialog");
        await dialog.getByText("My offers", { exact: true }).click({ timeout: PAGE_MS });
        s.note("Followed My offers to My items");
      } else {
        await closeResult(page, "shop-cancel-offer-done");
      }
      const failures = await watchAndReload(page, async () => {
        if (!await made.isVisible()) return { ok: false, shown: "Waiting for Made" };
        if (await made.getAttribute("aria-selected") !== "true") await made.click();
        const ready = await page.getByTestId("shop-empty").filter({ hasText: "You have not placed any bids" }).isVisible()
          || await page.getByTestId("shop-bid-row").first().isVisible();
        const count = await row.count();
        const cancel = await row.getByRole("button", { name: /^Cancel bid$/, disabled: false }).first().isVisible();
        // The Shop reads the chain before it asks the wallet to cancel, and refuses an offer that has ended: its Cancel is only late.
        const leftover = !price && late.options.since !== undefined && cancel ? "Cancel bid" : undefined;
        const cancelled = !!count && await row.getByText(/^Cancelled$/).first().isVisible();
        const amount = (await row.getByRole("cell").nth(2).allInnerTexts()).join("").match(/[\d.,]+/)?.[0]?.replaceAll(",", "");
        return {
          ok: ready && (price ? count === 1 && cancel && amount === price : !cancel && (count === 0 || cancelled)),
          leftover,
          shown: ready ? `${count} matching rows, ${amount ?? "no price"}, ${cancel ? "Cancel bid" : cancelled ? "Cancelled" : "no action"}` : "Waiting for bids",
        };
      }, s, "offers made", time, late.options);
      if (price && await row.count()) await follow(page, path, s, "the token");
      else {
        s.note("Used Back to return to the token");
        await page.goBack({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
      }
      if (here(page) !== path) throw new Error([...failures, "The token page did not open"].join(". "));
      const activity = page.getByTestId(land ? "land-activity" : "item-activity");
      const offers = activity.getByRole("tab", { name: /^Offers/ });
      const all = land ? activity.locator(".shop-landtoken__bid-row") : activity.getByTestId("activity-offer");
      const mine = all.filter({ has: page.locator(`a[href*="${lower(x.address)}" i]`) });
      failures.push(...await watchAndReload(page, async () => {
        if (!await offers.isVisible()) return { ok: false, shown: "Waiting for Offers" };
        if (await offers.getAttribute("aria-selected") !== "true") await offers.click();
        const loaded = await all.first().isVisible() || await activity.getByText(/no offers|first one to make an offer/i).first().isVisible();
        const count = await mine.count();
        const leftover = !price && late.options.since !== undefined && await pressable(mine, /^Cancel( bid| offer)?$/).count() ? "Cancel" : undefined;
        const cell = land ? mine.locator(".shop-landtoken__stat-value").nth(1) : mine.getByRole("cell").nth(1);
        const amount = (await cell.allInnerTexts()).join("").match(/[\d.,]+/)?.[0]?.replaceAll(",", "");
        return {
          ok: loaded && (price ? count === 1 && amount === price : !count),
          leftover,
          shown: loaded ? `${count} offers from ${x.name}, ${amount ?? "no price"}` : "Waiting for the token's offers",
        };
      }, s, "token offers", time, late.options));
      if (failures.length) throw new Error(failures.join(". "));
      return late.said();
    },
  };
}

/** The LAND page quotes the highest daily rate and lists the possible lengths. */
export function checkRentPrice(terms: Period[], amount: string, unit: string, offered: string): Reading {
  const clean = amount.replaceAll(",", "");
  const daily = terms.map((p) => parseEther(p.perDay)).reduce((a, b) => a > b ? a : b);
  const days = terms.map((p) => p.days);
  const last = days.pop()!;
  const expected = `(${days.length ? days.join(", ") + " or " : ""}${last} ${!days.length && last === 1 ? "day" : "days"})`;
  return {
    ok: /^\d+(?:\.\d+)?$/.test(clean) && parseEther(clean) === daily && /^\/\s*day$/.test(unit) && offered === expected,
    shown: amount ? `${amount} MANA ${unit} ${offered}` : "no rent price",
  };
}

export async function rentPrice(page: Page, terms: Period[]): Promise<Reading> {
  const box = page.getByTestId("land-sale-box");
  const tab = box.getByRole("tab", { name: "Rent", exact: true });
  if (await tab.isVisible() && await tab.getAttribute("aria-selected") !== "true") await tab.click();
  const price = box.getByTestId("land-rent-price");
  if (!await price.isVisible()) return { ok: false, shown: "no rent price" };
  const part = async (name: string) => (await price.locator(".shop-landtoken__" + name + ":visible").allInnerTexts()).join(" ").trim();
  return checkRentPrice(terms, await part("price-mana"), await part("per-day"), await part("rent-days"));
}

/** The same for its owner, who reads it in the notice of the LAND's page: “rent it for 2 MANA a day until …. It can be rented for 1 or 7 days.” */
export function checkRentTerms(terms: Period[], shown: string): Reading {
  const amount = /rent it for (\d[\d.,]*) MANA a day/i.exec(shown)?.[1] ?? "";
  const days = /It can be rented for ([^.]+)\./i.exec(shown)?.[1] ?? "";
  return checkRentPrice(terms, amount, "/ day", `(${days})`);
}

/** Until it is reloaded, the page of a LAND just listed says that it is, in place of its terms, and what can be done with the listing. */
export function justListedForRent(notices: string[], action: string): Reading {
  const said = notices.find((text) => /\bis listed for rent\.$/i.test(text.trim())) ?? "";
  return { ok: !!said && /^(edit|remove) rent listing$/i.test(action.trim()), shown: [said.trim() || "no rent price", action.trim()].filter(Boolean).join(", ") };
}

export function rentalPage(x: Person, token: () => Token, expected: Period[] | "claimed" | null, time = clock, changed = !expected || expected === "claimed"): Step {
  const title = expected === "claimed" ? "the claimed LAND" : expected ? "the rental at " + expected[0]!.perDay + " MANA a day and its periods" : "the removal of the rental";
  return {
    name: `${x.name} checks ${title} on the LAND page without reloading and after reloading`,
    part: "then", actor: x.name, onFailure: "goes on",
    async run(s) {
      const { page } = x;
      const path = pathFor(token());
      const late = afterSending(page, token(), changed, time);
      if (here(page) !== path) await follow(page, path, s, "the LAND page");
      const box = page.getByTestId("land-sale-box");
      let reloaded = false;
      const reload = (options: { waitUntil: "domcontentloaded"; timeout: number }) => { reloaded = true; return page.reload(options); };
      const failures = await watchAndReload({ reload }, async () => {
        if (here(page) !== path || !await page.getByTestId(LAND_ACTIONS).isVisible()) return { ok: false, shown: "what its owner can do is missing" };
        const terms = await landTerms(page);
        const button = page.getByTestId("land-rent-out");
        const action = await button.isVisible() ? (await button.innerText()).trim() : "";
        const offered = /rent it for/i.test(terms) || await box.getByTestId("land-rent").isVisible();
        if (!expected || expected === "claimed") {
          const ended = await page.getByTestId("land-branch").getByText(/the rental is over|rented until|still in the Rentals contract/i).first().isVisible();
          // Another notice can stand in for the terms while the listing is still open: only “Rent” says that it's gone.
          const settled = lower(action) === "rent";
          return { ok: settled && !offered && !ended, shown: offered ? "Rent is available" : ended ? "The rental is still shown" : settled ? "Rent, no rental" : action || "Waiting for the LAND" };
        }
        if (terms || reloaded) return checkRentTerms(expected, terms);
        return justListedForRent(await page.getByTestId("land-branch").getByText(/is listed for rent\.$/).allInnerTexts(), action);
      }, s, "LAND rental", time, late.options);
      if (failures.length) throw new Error(failures.join(". "));
      return late.said();
    },
  };
}

/** Go to My LAND opens My items. Its rented card links back to the parcel or Estate. */
export function renterPage(x: Person, token: () => Token, period: Period, end: () => Promise<number>, time = clock): Step {
  return {
    name: `${x.name} checks the rental in My items and on the LAND page without reloading and after reloading`,
    part: "then", actor: x.name, onFailure: "goes on",
    async run(s) {
      const { page } = x;
      const path = pathFor(token());
      const late = afterSending(page, token(), true, time);
      // The listing that this rental used: “Rent” can only be left over from that one, at that price.
      const newest = async () => (await shopApi<{ data?: { results?: { id: string; tenant: string | null }[] } }>(new URL(page.url()).origin, `rentals-listings?contractAddress=${token().contract}&tokenId=${token().tokenId}&limit=1`).catch(() => undefined))?.data?.results?.[0];
      let used = await newest();
      /** Whether the Shop's server says that it is the rental just made. It can take a while to say who rents it: until then, no. */
      const sameRental = async () => {
        const price = (await page.getByTestId("land-rent-price").locator("visible=true").allInnerTexts()).join(" ").replace(/\s+/g, " ").trim();
        if (price && !atRentPrice(price, period.perDay)) throw new Error(`the page offers another rental, at “${price}”`);
        const now = await newest();
        if (used && now && now.id !== used.id) throw new Error("the page offers another rental listing than the one that was just rented");
        used ??= now;
        if (now?.tenant && lower(now.tenant) !== lower(x.address)) throw new Error("the page offers “Rent”, and the Shop says that somebody else rents it");
        return !!now?.tenant;
      };
      const kind = lower(token().contract) === SEPOLIA_ESTATES ? "estate" : "parcel";
      const dates = await page.evaluate((ms) => (["long", "short"] as const).map((month) =>
        new Date(ms).toLocaleDateString("en-US", { month, year: "numeric", day: "numeric" })), await end());
      const rows = page.getByTestId("rented-land").filter({ has: page.locator(`a[href="${path}" i]`), visible: true });
      const card = async (): Promise<Reading> => {
        const count = await rows.count();
        if (count !== 1) return { ok: false, shown: count + " matching rentals in My items", at: count ? rows : page.getByText(/^You haven.t rented any LAND yet$/) };
        const shown = (await rows.locator("p").first().allInnerTexts()).join(" ").replace(/\s+/g, " ").trim();
        const active = await rows.getAttribute("data-ended") === null;
        const days = period.days + (period.days === 1 ? " day" : " days");
        const total = formatEther(parseEther(period.perDay) * BigInt(period.days));
        return { ok: active && shown === `Rented until ${dates[1]} · ${days} · ${total} MANA`, shown: shown || "no rental details" };
      };
      let compared = false, asked = -Infinity;
      const land = async (): Promise<Reading> => {
        const box = page.getByTestId("land-sale-box");
        const shown = (await box.locator(".shop-landtoken__upper:visible").allInnerTexts()).join(" ").replace(/\s+/g, " ").trim();
        const actions = (await box.locator("a:visible,button:visible").allInnerTexts()).map((word) => word.trim());
        const offered = await box.locator('[data-testid="land-buy"],[data-testid="land-rent"],[data-testid="land-price"],[data-testid="land-rent-price"]').count();
        const watched = late.options.since !== undefined;
        const again = watched && await box.locator('[data-testid="land-buy"]:visible').count() ? "Buy" : undefined;
        // The Shop reads on chain whether the listing still stands before it asks the wallet, so it refuses this one by itself.
        const leftover = watched && await box.locator('[data-testid="land-rent"]:visible').count() ? "Rent" : undefined;
        if (!leftover) [compared, asked] = [false, -Infinity];
        else if (!compared && time.now() - asked >= 1000) {
          asked = time.now();
          compared = await sameRental();
        }
        return {
          again, leftover,
          ok: here(page) === path && shown === `You are renting this ${kind} until ${dates[0]}.` && actions.some(action => lower(action) === "manage in creator hub") && !offered && !await page.getByTestId(LAND_ACTIONS).isVisible(),
          shown: [shown || "no tenant notice", ...actions, ...(offered ? ["still offered"] : [])].join(", "),
        };
      };
      const failures: string[] = [];
      const check = async (label: string, read: () => Promise<Reading>, reload = false) => {
        try {
          if (reload) await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
          await observe(read, s, label + (reload ? " after reloading" : " without reloading"), !reload, time, late.options.settleMs, late.options);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          s.note(message);
          failures.push(message);
        }
      };
      await page.getByRole("dialog").getByText("Go to My LAND", { exact: true }).click({ timeout: PAGE_MS });
      await check("My items", card);
      const missing = !await rows.first().isVisible();
      if (missing) await check("My items", card, true);
      if (await rows.first().isVisible()) {
        await follow(page, path, s, "the rented " + kind);
        await check("the rented " + kind, land);
        await check("the rented " + kind, land, true);
        if (!missing) {
          await page.goBack({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
          await check("My items", card, true);
        }
      }
      if (failures.length) throw new Error(failures.join(". "));
      return late.said();
    },
  };
}

/** The item page shows how many copies this buyer owns once the new token is indexed. */
export const copyPage = (c: Context, x: Person, token: () => Token, item: () => Item = () => c.item): Step => ({
  name: `${x.name} checks the number of copies without reloading and after reloading`,
  part: "then", actor: x.name, onFailure: "goes on",
  async run(s) {
    const { page } = x;
    const { contract, itemId } = item();
    const path = lower(new URL(itemUrl(c.sites, item())).pathname);
    await closeResult(page, "buy-modal-complete");
    let count: number | undefined;
    const failures = await watchAndReload(page, async () => {
      if (count === undefined && (await tokenRecord(c.sites, token()))?.owner === lower(x.address)) {
        const response = await shopApi<{ total: number }>(c.sites, `nfts?owner=${lower(x.address)}&contractAddress=${contract}&itemId=${itemId}&first=1`);
        if (response?.total && Number.isSafeInteger(response.total)) {
          count = response.total;
          s.note(`The Shop counts ${count} copies including the new token`);
        }
      }
      const note = page.getByTestId("you-own-note");
      const shown = await note.isVisible() ? await note.innerText() : "No owned copies shown";
      const copies = /You own ([\d,]+) cop(?:y|ies)\b/i.exec(shown)?.[1];
      return { ok: here(page) === path && !!copies && Number(copies.replaceAll(",", "")) === count, shown };
    }, s, "buyer’s item page");
    if (failures.length) throw new Error(failures.join(". "));
  },
});

/** Start before the click so even a brief return between screenshots is recorded. */
export function watchName(path: string) {
  let seenAt: number | undefined;
  let goneAt: number | undefined;
  let returned = false;
  let loading = true;
  const read = () => {
    loading = true;
    if (location.pathname !== "/shop/my-items" || location.search !== "?section=names") return;
    const visible = (s: string) => [...document.querySelectorAll<HTMLElement>(s)].filter(el => el.getClientRects().length);
    const cards = visible('[data-testid="my-items-browse"] [data-testid="shop-asset-tile"]');
    const present = cards.some(el => [el, ...el.querySelectorAll("a[href]")].some(link =>
      link instanceof HTMLAnchorElement && link.origin === location.origin && link.pathname.toLowerCase() === path));
    if (present) {
      seenAt ??= performance.now();
      if (goneAt !== undefined) returned = true;
    } else {
      if (visible('[aria-busy="true"], [role="progressbar"]').length ||
          (!cards.length && !visible('[data-testid="owned-empty"]').some(el => el.innerText.includes("No NAMEs yet")))) return;
      goneAt ??= performance.now();
    }
    loading = false;
  };
  const observer = new MutationObserver(read);
  observer.observe(document, { childList: true, subtree: true, attributes: true });
  read();
  return {
    sample() {
      read();
      const visibleMs = seenAt === undefined ? undefined : (goneAt ?? performance.now()) - seenAt;
      return { visibleMs, gone: goneAt !== undefined, returned, loading };
    },
    stop() { observer.disconnect(); },
  };
}

async function nameShelf(page: Page, path: string, s: StepTools, reload: boolean, time: typeof clock) {
  const label = "A's My items " + (reload ? "after reloading" : "from the transfer dialog");
  const watch = await page.evaluateHandle(watchName, path);
  try {
    if (!reload) await page.getByTestId("shop-transfer-done").getByRole("button", { name: "Go to my items" }).click({ timeout: PAGE_MS });
    let missing: number | undefined;
    let noted = false;
    await s.wait(label + " to show the NAME is gone", async () => {
      const { visibleMs, gone, returned, loading } = await watch.evaluate(w => w.sample());
      if (returned || (visibleMs !== undefined && !reload)) {
        const why = label + (returned ? " showed the NAME again after it disappeared" : " still showed the transferred NAME");
        await s.shot(why, false);
        throw new Error(why);
      }
      if (visibleMs !== undefined && !noted) {
        noted = true;
        s.note(label + " showed the transferred NAME");
        if (!gone) await s.shot(label + " shows the NAME", false);
      }
      if (visibleMs !== undefined && (gone ? visibleMs > 10_000 : visibleMs >= 10_000))
        throw new Error(label + (gone ? " showed the NAME for " + seconds(visibleMs) + ", longer than ten seconds" : " still shows the NAME after ten seconds"));
      if (loading || !gone) return;
      if (missing === undefined) {
        missing = time.now();
        if (visibleMs !== undefined) s.note("The NAME disappeared after " + seconds(visibleMs));
        await s.shot(label + " without the NAME", false);
        if ((await watch.evaluate(w => w.sample())).returned) throw new Error(label + " showed the NAME again");
      }
      if (reload && time.now() - missing < 30_000) return;
      if (reload) s.note("The NAME stayed gone for 30 seconds after reloading");
      return true;
    }, PAGE_MS + (reload ? 30_000 : 0));
  } finally {
    await watch.evaluate(w => w.stop()).catch(() => {});
    await watch.dispose();
  }
}

/** My items → token → transfer → My items. Skip the transfer route in both directions. */
export const sentName = (x: Person, token: () => Token, time = clock): Step => ({
  name: "A checks that the NAME is gone from My items and the token has no owner actions without reloading and after reloading",
  part: "then", actor: x.name, onFailure: "goes on",
  async run(s) {
    const { page } = x;
    const path = pathFor(token());
    const options = { timeout: PAGE_MS, waitUntil: "domcontentloaded" } as const;
    const failures: string[] = [];
    const check = async (probe: () => Promise<void>) => {
      try { await probe(); }
      catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        s.note(why);
        failures.push(why);
      }
    };
    const origin = new URL(page.url()).origin;
    const shelf = origin + "/shop/my-items?section=names";
    await check(() => nameShelf(page, path, s, false, time));
    if (page.url() !== shelf) throw new Error([...failures, "Go to my items did not open Names"].join(". "));
    const read = async () => checkOwner(await ownerView(page, token(), "token"), "sold");
    await check(async () => {
      await page.evaluate(() => history.go(-2));
      await page.waitForURL(u => u.origin === origin && lower(u.pathname) === path, options);
      await observe(read, s, "token without reloading", true, time);
    });
    await check(async () => {
      await page.evaluate(() => history.go(2));
      await page.waitForURL(shelf, options);
      await page.reload({ ...options, waitUntil: "commit" });
      await nameShelf(page, path, s, true, time);
    });
    await check(async () => {
      await page.goto(origin + path, options);
      await observe(read, s, "token after reloading", false, time);
    });
    if (failures.length) throw new Error(failures.join(". "));
  },
});

/** The same action as a button or, in the offers of a LAND's page, as a link. */
const pressable = (within: Page | Locator, name: RegExp) => within.getByRole("button", { name, disabled: false }).or(within.getByRole("link", { name })).locator("visible=true");

/** Whether the page offers the rental at this price, and not at one that only ends or starts like it. */
export const atRentPrice = (shown: string, perDay: string) => new RegExp(`(^|[^\\d.,])${perDay.replace(".", "\\.")} MANA`).test(shown);

/** The token just bought on Ethereum, still on sale: buying it again would only cost another fee. */
export const soldAgain = (reading: Reading, { buy }: Pick<OwnerView, "buy">, token: Token): Reading => buy && onEthereum(token) ? { ...reading, again: "Buy" } : reading;

export const ownerPage = (x: Person, token: () => Token, expected: string, action?: "purchase" | "transfer" | "lost reply" | "edit"): Step => ({
  name: `${x.name} checks ${action === "transfer" || action === "lost reply" ? "the item after transferring it" : action === "purchase" ? "the item after buying it" : expected === "sold" ? "the item after accepting" : expected === "off" ? "the item off sale" : "the listing for " + expected + " MANA"} without reloading and after reloading`,
  part: "then", actor: x.name, onFailure: "goes on",
  async run(s) {
    const { page } = x;
    const t = token();
    const start = confirmedAt.get(page) ?? clock.now();
    // A purchase has a watch of its own; a listing alone, which is only signed, sends nothing.
    const late = afterSending(page, t, action !== "purchase" && (action === "edit" || expected === "off" || expected === "sold"));
    const path = pathFor(t);
    const land = [SEPOLIA_LAND, SEPOLIA_ESTATES].some((contract) => lower(t.contract) === contract);
    const done = action === "purchase" && x.mail ? "ethereum-send" : action === "purchase" ? (await page.getByTestId("order-complete").isVisible() ? "order-complete" : "buy-modal-complete")
      : action === "transfer" ? "shop-transfer-done"
      : expected === "sold" ? "shop-accept-done" : expected === "off" ? "shop-remove-done" : "shop-sell-done";
    const buyer = action === "purchase" ? buyingTabs.get(page) : undefined;
    if (action !== "lost reply") await closeResult(page, done);
    if (buyer) buyer.onToken = true;
    if (here(page) !== path) await follow(page, path, s, "the item");
    const view: OwnerView["view"] = land ? "land" : "token";
    const original = page.url();
    let reloaded = false;
    const reload = async (options: { waitUntil: "domcontentloaded"; timeout: number }) => {
      reloaded = true;
      if (buyer) buyer.onToken = false;
      if (buyer && here(page) !== path) return page.goto(original, options);
      return page.reload(options);
    };
    const failures = await watchAndReload({ reload }, async () => {
      const seen = await ownerView(page, t, view, !!buyer);
      const state = checkOwner(seen, expected, !!x.mail, !!buyer);
      if (!buyer && action === "purchase" && await page.locator('[data-testid="land-buy"]:visible, [data-testid="cta-buy"]:visible, [data-testid="cta-buy-now"]:visible').count()) {
        return { ok: false, shown: state.shown + ", Buy" };
      }
      // The offer was taken from this window, which knows it: accepting it again would only cost another fee. Once the page is
      // loaded again, it has to ask the chain first.
      const accept = pressable(page, /^Accept$/);
      if (!action && expected === "sold" && late.options.since !== undefined && await accept.count()) return { ...state, again: "Accept", at: accept, never: !reloaded };
      return buyer ? soldAgain(state, seen, t) : state;
    }, s, buyer ? view + " in the buying tab" : view, clock, {
      ...late.options,
      answered: late.answered,
      after: async label => {
        if (!label.endsWith("without reloading") || !(buyer?.measure || buyer?.settles)) return;
        await visitShelf(page, path, land ? "land" : lower(t.contract) === SEPOLIA_NAMES ? "names" : undefined, buyer, s);
        if (buyer.settles && buyer.unseen) throw new Error(`the test couldn't look at My items in the browser that bought it: ${buyer.unseen}`);
        if (buyer.settles && !buyer.first && !buyer.published) throw new Error("My items doesn't show the purchase first, as “Just bought”, in the browser that bought it");
      },
    });
    let said = late.said();
    if (buyer?.settles) {
      try {
        said = await optionsCome({ reload }, async () => {
          const seen = await ownerView(page, t, view, true);
          const { ok, shown } = checkOwner(seen, expected, !!x.mail, true);
          return { buy: !!seen.buy, options: ok && !seen.notice, shown };
        }, s, start, clock, late.answered);
      } catch (e) {
        failures.push(e instanceof Error ? e.message : String(e));
      }
    }
    if (failures.length) throw new Error(failures.join(". "));
    return said;
  },
});
