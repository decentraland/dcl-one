// What this browser saw confirmed of a token (put on sale, taken off it, given away, bought, rented), for the token's page and My
// items: their reads can answer from before the change, and the pages show the change until they no longer do.

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { OwnedToken } from "@shop/detail/api";
import type { ManaWei } from "@shop/model/money";
import { itemIdFromTokenId } from "@shop/detail/lib/token-id";
import { forgetSaleChanges } from "@/data/lib/shop/sale-changes";
import { tokenKey } from "../store/cancelledOffers";

type Change = { owner: string; at: number; wei: ManaWei; tradeId: string };
type Token = { contractAddress: string; tokenId: string };

/** How long a change is shown over reads that don't have it. Past it, what they say stands. */
export const CONFIRMED_FOR_MS = 10 * 60_000;
export const FIRST_READ_MS = 3_000;
export const LAST_READ_MS = 30_000;

const changes = new Map<string, Change>();
/** Listings taken down here: one never goes back on sale. */
const cancelled = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

/** What a listing is known by: a signed one by its trade, an on-chain order by its own id. The server gives an order's trade as null or empty. */
export const listingId = (tradeId: string | null | undefined, orderId: string | null | undefined): string | undefined => tradeId || orderId || undefined;

/** How a copy made here looks, from the item it is of: the server has nothing of it yet. */
export type ItemLook = { name: string; image: string; category: "wearable" | "emote"; rarity?: string; urn?: string };

/** What the account's items will have once their reads tell of a purchase: a token, new copies of an item, or a NAME. */
type Goal =
  /** `hash`: the transaction seen confirmed. Without one the purchase is only waited for: no page shows it as the buyer's. */
  | { kind: "token"; contractAddress: string; tokenId: string; hash: string | null; tradeId: string | null; item?: ItemLook }
  /** `since`: when the first of them was bought, for copies of several purchases waited for together. */
  | { kind: "copies"; contractAddress: string; itemId: string; copies: number; since?: number }
  | { kind: "name"; name: string };
/**
 * `sent`: still confirming when its dialog stopped waiting, and shown nowhere until the chain says the token is the account's.
 * It goes with the page. `unchecked`: kept from before a reload, and shown nowhere until the chain says the token is still the account's. `undone`:
 * the network dropped the block it was in, and may still take it again. `failed`: it says it didn't go through.
 */
type Standing = "sent" | "unchecked" | "done" | "undone" | "failed";
export type Purchase = Goal & { id: string; account: string; chainId: number; at: number; until: number; standing: Standing; late: boolean };

/** How long a purchase that never shows in the reads is kept, in this tab. */
const KEPT_FOR_MS = 24 * 60 * 60_000;
/** The public facts it takes to ask again after a reload: no answer, and nothing anyone signed. */
const BOUGHT_KEY = "dcl-shop-bought:v1";
let purchases: readonly Purchase[] | null = null;
/** The tokens a dialog of this page is buying, by account, from the buyer's press until that purchase ends. */
const buying = new Set<string>();
/** The transactions `followPurchase` was told of, by account, and those of them it was told went through. */
const followed = new Set<string>();
/** The purchases that ended because the reads have them, by account. */
const arrived = new Set<string>();
/** Who is signed in; undefined while no page has said. */
let holder: string | null | undefined;

/**
 * A token this page saw leave `account`, or that may have. `unchecked`: one that may have, or kept from before a reload; it hides
 * nothing until the chain names another owner.
 */
export type SentAway = Token & { account: string; chainId: number; at: number; standing: "unchecked" | "done"; /** When it was known to have left: a node can be behind that. */ stood: number };
/** The public facts it takes to ask again after a reload. */
const SENT_KEY = "dcl-shop-sent:v1";
let sentAway: readonly SentAway[] | null = null;

/**
 * A LAND or Estate `account` rented here, seen confirmed. `listing`: the rental listing it took, and `days` those it took it for,
 * when known. `standing`: `unchecked`, one kept from before a reload whose `until` passed: it shows nothing unless the chain says
 * that the Rentals contract still holds the LAND.
 */
export type RentedHere = Token & { account: string; chainId: number; listing: string | null; days: number | null; sentAt: number; at: number; until: number; standing: "unchecked" | "done" };
/** The public facts it takes to still say so after a reload. */
const RENTED_KEY = "dcl-shop-rented:v1";
/** A rental takes a day at least. One sent longer ago may be over. */
const SHORTEST_RENTAL_MS = 24 * 60 * 60_000;
let rentedHere: readonly RentedHere[] | null = null;

/** An item its creator put on sale here, new copies of it, for My Store: its reads may not have it on sale yet. */
export type ItemListed = { account: string; contractAddress: string; itemId: string; priceCredits: number; tradeId: string; at: number };
const NO_ITEMS: readonly ItemListed[] = [];
let itemsListed = NO_ITEMS;

/** A discount its creator ended here, seen confirmed: the server can have it as running for minutes, also after a reload. */
type DiscountEnded = { account: string; id: string; at: number };
/** The public facts it takes to still say so after a reload. */
const ENDED_KEY = "dcl-shop-ended-discounts:v1";
const NO_DISCOUNTS: readonly DiscountEnded[] = [];
let discountsEnded: readonly DiscountEnded[] | null = null;

const keyOf = ({ contractAddress, tokenId }: Token) => `${contractAddress.toLowerCase()}-${tokenId}`;

function notify() {
  version++;
  for (const listener of listeners) listener();
}

export function confirmListed(token: Token, owner: string, wei: ManaWei, tradeId: string): void {
  changes.set(keyOf(token), { owner: owner.toLowerCase(), wei, tradeId, at: Date.now() });
  forgetSent(token);
  notify();
}

/** The token left `owner`: a transfer, or a sale to an offer, that this page saw confirmed. */
export function confirmGone(token: Token & { chainId: number }, owner: string): void {
  changes.delete(keyOf(token));
  writeLeft(token, owner, "done");
}

/** `owner`'s transfer went out, or may have: nothing is hidden until the chain names another owner, with its dialog closed too. */
export const mayLeave = (token: Token & { chainId: number }, owner: string): void => writeLeft(token, owner, "unchecked");

function writeLeft(token: Token & { chainId: number }, owner: string, standing: SentAway["standing"]): void {
  const account = owner.toLowerCase();
  if (holder !== undefined && holder !== account) return notify();
  const { contractAddress, tokenId: its, chainId } = token;
  const others = readSent().filter((s) => s.account === account && !isSent(s, token));
  const now = Date.now();
  writeSent([...others, { account, contractAddress: contractAddress.toLowerCase(), tokenId: its, chainId, at: now, standing, stood: now }]);
}

const isSent = (s: SentAway, token: Token & { chainId?: number }) => keyOf(s) === keyOf(token) && (token.chainId === undefined || s.chainId === token.chainId);

function readSent(): readonly SentAway[] {
  if (sentAway) return sentAway;
  if (typeof window === "undefined") return NONE_SENT;
  const now = Date.now();
  return (sentAway = readKept(SENT_KEY).flatMap((v): SentAway[] =>
    v && text(v.account) && text(v.contractAddress) && typeof v.tokenId === "string" && /^\d+$/.test(v.tokenId) && typeof v.chainId === "number" && typeof v.at === "number" && now - v.at < KEPT_FOR_MS
      ? [{ account: v.account, contractAddress: v.contractAddress, tokenId: v.tokenId, chainId: v.chainId, at: v.at, standing: "unchecked", stood: v.at }]
      : [],
  ));
}

function writeSent(next: readonly SentAway[]): void {
  sentAway = next;
  keep(SENT_KEY, next.map(({ standing: _standing, stood: _stood, ...facts }) => facts));
  notify();
}

/** The token is the account's again, or the reads have it as gone. */
export function forgetSent(token: Token & { chainId?: number }): void {
  const left = readSent().filter((s) => !isSent(s, token));
  if (left.length !== readSent().length) writeSent(left);
}

/** The chain names another owner. */
export function sentStands(sent: SentAway): void {
  if (readSent().some((s) => s === sent && s.standing !== "done")) writeSent(readSent().map((s) => (s === sent ? { ...s, standing: "done", stood: Date.now() } : s)));
}

const NONE_SENT: readonly SentAway[] = [];
export const useSent = (): readonly SentAway[] => useSyncExternalStore(subscribe, readSent, () => NONE_SENT);

/** Whether `account` no longer has the token, whatever the reads say: it was seen leaving it here. */
export const leftHere = (all: readonly SentAway[], token: Token & { chainId: number }, account: string | null | undefined): boolean =>
  !!account && all.some((s) => s.standing === "done" && s.account === account.toLowerCase() && isSent(s, token));

const NONE_RENTED: readonly RentedHere[] = [];

function readRented(): readonly RentedHere[] {
  if (rentedHere) return rentedHere;
  if (typeof window === "undefined") return NONE_RENTED;
  const now = Date.now();
  return (rentedHere = readKept(RENTED_KEY).flatMap((v): RentedHere[] =>
    v && text(v.account) && text(v.contractAddress) && text(v.tokenId) && /^\d+$/.test(v.tokenId) && typeof v.chainId === "number" && (v.listing === null || text(v.listing)) && (v.days === null || typeof v.days === "number") &&
    typeof v.sentAt === "number" && typeof v.at === "number" && typeof v.until === "number" && now - v.at < KEPT_FOR_MS
      ? [{ account: v.account, contractAddress: v.contractAddress, tokenId: v.tokenId, chainId: v.chainId, listing: v.listing, days: v.days, sentAt: v.sentAt, at: v.at, until: v.until, standing: now < v.until ? "done" : "unchecked" }]
      : [],
  ));
}

function writeRented(next: readonly RentedHere[]): void {
  rentedHere = next;
  keep(RENTED_KEY, next.map(({ standing: _standing, ...facts }) => facts));
  notify();
}

/** The chain confirmed that `account` rented the token. `at`: when that was known. */
export function confirmRented(token: Token & { chainId: number }, rental: { listing: string | null; days: number | null; sentAt: number | null }, account: string, at = Date.now()): void {
  const owner = account.toLowerCase();
  const sentAt = rental.sentAt ?? at;
  if ((holder !== undefined && holder !== owner) || Date.now() - sentAt >= SHORTEST_RENTAL_MS || Date.now() - at >= CONFIRMED_FOR_MS) return;
  const { contractAddress, tokenId: its, chainId } = token;
  // Told again by another of its pages: counted from the first time. A LAND isn't rented twice in a day.
  const before = readRented().find((r) => r.account === owner && isRented(r, token));
  writeRented([...readRented().filter((r) => r.account !== owner || !isRented(r, token)), { account: owner, contractAddress: contractAddress.toLowerCase(), tokenId: its, chainId, listing: rental.listing ?? before?.listing ?? null, days: rental.days, sentAt, at: before?.at ?? at, until: before?.until ?? at + CONFIRMED_FOR_MS, standing: before?.standing ?? "done" }]);
}

const isRented = (r: RentedHere, token: Token & { chainId: number }) => r.chainId === token.chainId && keyOf(r) === keyOf(token);

/** The reads have the rental, or the chain no longer says that the Rentals contract holds the LAND. */
export function forgetRented(rented: RentedHere): void {
  if (readRented().includes(rented)) writeRented(readRented().filter((r) => r !== rented));
}

/** The chain says that the Rentals contract still holds the LAND, past what it was waited for. */
export function rentedStands(rented: RentedHere): void {
  if (readRented().includes(rented)) writeRented(readRented().map((r) => (r === rented ? { ...r, standing: "done", until: Date.now() + CONFIRMED_FOR_MS } : r)));
}

/** Everything rented here, whoever rented it. */
export const useRentals = (): readonly RentedHere[] => useSyncExternalStore(subscribe, readRented, () => NONE_RENTED);

/** What `account` rented of that token here. */
export function useRented(token: (Token & { chainId: number }) | null, account: string | null): RentedHere | null {
  const all = useRentals();
  return (token && account && all.find((r) => r.account === account.toLowerCase() && isRented(r, token))) || null;
}

/** `id`: a signed listing's trade, or an on-chain order's own id. */
export function confirmCancelled(id: string): void {
  cancelled.add(id.toLowerCase());
  for (const [key, change] of changes) if (change.tradeId.toLowerCase() === id.toLowerCase()) changes.delete(key);
  itemsListed = itemsListed.filter((i) => i.tradeId.toLowerCase() !== id.toLowerCase());
  notify();
}

/** Whether the listing with that id was taken down here. */
export const useCancelledHere = (id: string | null | undefined): boolean => useSyncExternalStore(subscribe, () => !!id && cancelled.has(id.toLowerCase()), () => false);

const isItem = (a: { contractAddress: string; itemId: string }, b: { contractAddress: string; itemId: string }) =>
  a.itemId === b.itemId && a.contractAddress.toLowerCase() === b.contractAddress.toLowerCase();

export function confirmItemListed(listed: Omit<ItemListed, "at">): void {
  const account = listed.account.toLowerCase();
  if (holder !== undefined && holder !== account) return;
  itemsListed = [...itemsListed.filter((i) => i.account !== account || !isItem(i, listed)), { ...listed, account, at: Date.now() }];
  notify();
}

/** My Store's reads have them on sale, or never did in all the time they are waited for: what the reads say stands. */
export function forgetItemsListed(those: readonly ItemListed[]): void {
  const left = itemsListed.filter((i) => !those.includes(i));
  if (left.length === itemsListed.length) return;
  itemsListed = left;
  notify();
}

export const useItemsListed = (): readonly ItemListed[] => useSyncExternalStore(subscribe, () => itemsListed, () => NO_ITEMS);

function readEnded(): readonly DiscountEnded[] {
  if (discountsEnded) return discountsEnded;
  if (typeof window === "undefined") return NO_DISCOUNTS;
  const now = Date.now();
  return (discountsEnded = readKept(ENDED_KEY).flatMap((v): DiscountEnded[] =>
    v && text(v.account) && text(v.id) && typeof v.at === "number" && now - v.at < KEPT_FOR_MS ? [{ account: v.account, id: v.id, at: v.at }] : [],
  ));
}

function writeEnded(next: readonly DiscountEnded[]): void {
  discountsEnded = next;
  keep(ENDED_KEY, next);
  notify();
}

export function confirmDiscountEnded(id: string, creator: string): void {
  const account = creator.toLowerCase();
  if (holder !== undefined && holder !== account) return;
  writeEnded([...readEnded().filter((d) => d.account !== account || d.id !== id), { account, id, at: Date.now() }]);
}

export const useDiscountsEnded = (): readonly DiscountEnded[] => useSyncExternalStore(subscribe, readEnded, () => NO_DISCOUNTS);

const goalId = (goal: Goal, chainId: number) =>
  goal.kind === "token"
    ? `${chainId}|${keyOf(goal)}`
    : goal.kind === "copies"
      ? `${chainId}|copies|${goal.contractAddress.toLowerCase()}|${goal.itemId}`
      : `${chainId}|name|${goal.name.toLowerCase()}`;

const tokenId = (token: Token & { chainId: number }) => goalId({ kind: "token", ...token, hash: null, tradeId: null }, token.chainId);

const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const isLook = (v: unknown): v is ItemLook => {
  const { name, image, category } = (v ?? {}) as Record<string, unknown>;
  return typeof name === "string" && typeof image === "string" && (category === "wearable" || category === "emote");
};
const isGoal = (v: Record<string, unknown>) =>
  v.kind === "token"
    ? text(v.contractAddress) && text(v.tokenId) && (v.hash === null || text(v.hash)) && (v.tradeId === null || text(v.tradeId)) && (v.item === undefined || isLook(v.item))
    : v.kind === "copies"
      ? text(v.contractAddress) && text(v.itemId) && typeof v.copies === "number" && (v.since === undefined || typeof v.since === "number")
      : v.kind === "name" && text(v.name);

function readKept(key: string): readonly (Record<string, unknown> | null)[] {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return Array.isArray(kept) ? kept : [];
  } catch {
    // Storage that can't be read keeps nothing.
    return [];
  }
}

function keep(key: string, facts: readonly object[]): void {
  try {
    if (facts.length > 0) sessionStorage.setItem(key, JSON.stringify(facts));
    else sessionStorage.removeItem(key);
  } catch {
    // Storage that can't be written: a reload forgets it.
  }
}

function readPurchases(): readonly Purchase[] {
  if (purchases) return purchases;
  if (typeof window === "undefined") return [];
  const now = Date.now();
  purchases = readKept(BOUGHT_KEY).flatMap((v): Purchase[] =>
    v && isGoal(v) && text(v.account) && typeof v.chainId === "number" && typeof v.at === "number" && now - v.at < KEPT_FOR_MS
      ? [{ ...(v as unknown as Goal), id: goalId(v as unknown as Goal, v.chainId), account: v.account, chainId: v.chainId, at: v.at, until: v.at + CONFIRMED_FOR_MS, standing: "unchecked", late: false }]
      : [],
  );
  return purchases;
}

function writePurchases(next: readonly Purchase[]): void {
  purchases = next;
  keep(
    BOUGHT_KEY,
    next.filter((p) => p.standing !== "failed" && p.standing !== "sent").map(({ id: _id, until: _until, standing: _standing, late: _late, ...facts }) => facts),
  );
  notify();
}

const buyKey = (token: Token & { chainId: number }, account: string) => `${account.toLowerCase()}|${tokenKey(token)}`;

/** The buyer pressed to buy the token: what this page then sees go through is new. */
export const startBuying = (token: Token & { chainId: number }, account: string): void => void buying.add(buyKey(token, account));

/** The purchase failed, or it isn't known how it ended: what is found of it later isn't. */
export function stopBuying(token: Token & { chainId: number }, account: string): void {
  buying.delete(buyKey(token, account));
  forgetPurchases(readPurchases().filter((p) => p.standing === "sent" && p.account === account.toLowerCase() && p.id === tokenId(token)).map((p) => p.id));
}

/**
 * The purchase this page sent is still confirming, and its buyer may close the dialog that follows it: its pages look for its
 * end too. `hash`: a transaction of it, whose failure ends it. Only the token's owner says it went through.
 */
export function followSent(token: Token & { chainId: number }, hash: string, account: string): void {
  const [id, owner, now] = [tokenId(token), account.toLowerCase(), Date.now()];
  if (!buying.has(buyKey(token, account)) || readPurchases().some((p) => p.account === owner && p.id === id)) return;
  const { chainId, contractAddress, tokenId: its } = token;
  writePurchases([...readPurchases(), { kind: "token", contractAddress, tokenId: its, hash, tradeId: null, id, account: owner, chainId, at: now, until: now + CONFIRMED_FOR_MS, standing: "sent", late: false }]);
}

/**
 * `account`'s purchase of the token was sent, from this press or from before: a reload, another tab. It is shown nowhere until
 * the chain says the token is the account's, however late it is noticed here. `through`: its transaction went through, so the
 * chain is asked at once. Each is taken once, as its sender repeats itself.
 */
export function followPurchase(token: Token & { chainId: number }, hash: string, account: string, through: boolean): void {
  const [id, owner, now] = [tokenId(token), account.toLowerCase(), Date.now()];
  const sent = `${owner}|${hash.toLowerCase()}`;
  if ((holder !== undefined && holder !== owner) || followed.has(`${sent}|through`) || (!through && followed.has(sent))) return;
  // The reads had it before its sender said that it went through.
  const over = followed.has(sent) && arrived.has(`${owner}|${id}`);
  followed.add(through ? `${sent}|through` : sent);
  if (over) return;
  const before = readPurchases().find((p) => p.account === owner && p.id === id);
  const same = before?.kind === "token" && before.hash?.toLowerCase() === hash.toLowerCase();
  if (same && before.standing !== "sent") return;
  arrived.delete(`${owner}|${id}`);
  const { chainId, contractAddress, tokenId: its } = token;
  writePurchases([...readPurchases().filter((p) => p !== before), { kind: "token", contractAddress, tokenId: its, hash, tradeId: null, id, account: owner, chainId, at: now, until: now + CONFIRMED_FOR_MS, standing: "sent", late: false }]);
}

/** That transaction didn't buy it: what was followed by it is over. Another purchase of the token is still followed. */
export function stopFollowing(hash: string, account: string): void {
  const its = (p: Purchase) => p.kind === "token" && p.standing === "sent" && p.account === account.toLowerCase() && p.hash?.toLowerCase() === hash.toLowerCase();
  forgetPurchases(readPurchases().filter(its).map((p) => p.id));
}

/**
 * `account` bought `goal`: My items asks for it until its reads have it. A token is taken once per press on this page
 * (`startBuying`): one found done after a reload, or that another tab sent, may have been sold since. Answers whether it is kept.
 */
export function confirmBought(goal: Goal, account: string, chainId: number): boolean {
  const [id, owner, now] = [goalId(goal, chainId), account.toLowerCase(), Date.now()];
  // One that ends after its buyer left is theirs to find: nothing of it is kept here.
  if (holder !== undefined && holder !== owner) return false;
  if (goal.kind === "token" && !buying.delete(buyKey({ ...goal, chainId }, owner))) return false;
  const mine = readPurchases().filter((p) => p.account === owner);
  const before = mine.find((p) => p.id === id);
  // Two purchases of one item are waited for together.
  const copies = goal.kind === "copies" && before?.kind === "copies" ? { copies: goal.copies + before.copies, since: before.since ?? before.at } : {};
  if (goal.kind === "token") {
    changes.delete(keyOf(goal));
    forgetSent({ ...goal, chainId });
  }
  arrived.delete(`${owner}|${id}`);
  writePurchases([...mine.filter((p) => p.id !== id), { ...goal, ...copies, id, account: owner, chainId, at: now, until: now + CONFIRMED_FOR_MS, standing: "done", late: false }]);
  return true;
}

/**
 * The receipt of copies `account` bought on this page names them: My items shows those tokens instead of waiting for as many.
 * Nothing when it waits for none any more: its reads have them, or another account is here now.
 */
export function confirmMinted(item: { contractAddress: string; itemId: string }, tokenIds: readonly string[], hash: string, look: ItemLook, account: string, chainId: number): void {
  const [owner, now, all] = [account.toLowerCase(), Date.now(), readPurchases()];
  const waited = all.find((p) => p.account === owner && p.id === goalId({ kind: "copies", ...item, copies: 0 }, chainId));
  if (waited?.kind !== "copies") return;
  const made = tokenIds.map((its): Purchase => {
    const goal: Goal = { kind: "token", contractAddress: item.contractAddress.toLowerCase(), tokenId: its, hash, tradeId: null, item: look };
    return { ...goal, id: goalId(goal, chainId), account: owner, chainId, at: now, until: now + CONFIRMED_FOR_MS, standing: "done", late: false };
  }).filter(({ id }) => !all.some((p) => p.account === owner && p.id === id));
  const left = waited.copies - made.length;
  writePurchases([...all.flatMap((p) => (p !== waited ? [p] : left > 0 ? [{ ...waited, copies: left }] : [])), ...made]);
}

export function forgetPurchases(ids: readonly string[]): void {
  const now = readPurchases();
  const left = now.filter((p) => !ids.includes(p.id));
  if (left.length !== now.length) writePurchases(left);
}

/** The reads have them now: they are over, and still in My items. */
export function purchasesArrived(those: readonly Purchase[]): void {
  for (const p of those) arrived.add(`${p.account}|${p.id}`);
  forgetPurchases(those.map((p) => p.id));
}

export function updatePurchase(id: string, patch: Partial<Pick<Purchase, "standing" | "late" | "at" | "until">>): void {
  const now = readPurchases();
  if (!now.some((p) => p.id === id && Object.entries(patch).some(([key, value]) => p[key as keyof Purchase] !== value))) return;
  writePurchases(now.map((p) => (p.id === id ? { ...p, ...patch } : p)));
}

/** Who is signed in now, and who was: on a sign-out or another account, what the last one bought here is no longer kept. */
export function purchasesChangeHands(account: string | null, before: string | null): void {
  holder = account?.toLowerCase() ?? null;
  if (before && before.toLowerCase() !== holder) {
    buying.clear();
    followed.clear();
    arrived.clear();
  }
  if (before && before.toLowerCase() !== holder) {
    forgetItemsListed(itemsListed.filter((i) => i.account === before.toLowerCase()));
    forgetSaleChanges();
    if (readRented().length > 0) writeRented(readRented().filter((r) => r.account !== before.toLowerCase()));
    if (readEnded().length > 0) writeEnded(readEnded().filter((d) => d.account !== before.toLowerCase()));
  }
  if (before && before.toLowerCase() !== holder && readSent().length > 0) writeSent(readSent().filter((s) => s.account !== before.toLowerCase()));
  if (before && before.toLowerCase() !== holder) forgetPurchases(readPurchases().filter((p) => p.account === before.toLowerCase()).map((p) => p.id));
}

const NONE: readonly Purchase[] = [];
/** Everything bought here that the reads may not have yet, whoever bought it. */
export const usePurchases = (): readonly Purchase[] => useSyncExternalStore(subscribe, readPurchases, () => NONE);

/** The purchase a token's page shows over its reads: one seen confirmed that still stands. A contract's address can be another chain's too. */
export const boughtHere = (all: readonly Purchase[], token: Token & { chainId: number }, account?: string | null) =>
  all.find((p) => p.kind === "token" && p.hash !== null && p.standing === "done" && p.chainId === token.chainId && keyOf(p) === keyOf(token) && (account === undefined || p.account === account?.toLowerCase()));

/** Whether My items has the token `account` bought here: from the purchase that stands, or because its reads got it. */
export const inMyItems = (all: readonly Purchase[], token: Token & { chainId: number }, account: string): boolean =>
  !!boughtHere(all, token, account) || arrived.has(`${account.toLowerCase()}|${tokenId(token)}`);

/** The same, for the copies of an item bought here: once none of them is waited for with no token of its own. */
export const copiesInMyItems = (all: readonly Purchase[], item: { contractAddress: string; itemId: string; chainId: number }, account: string): boolean => {
  const [owner, copies] = [account.toLowerCase(), goalId({ kind: "copies", ...item, copies: 0 }, item.chainId)];
  const its = `${item.chainId}|${item.contractAddress.toLowerCase()}-`;
  const isCopy = (id: string) => id === copies || (id.startsWith(its) && itemIdFromTokenId(id.slice(its.length)) === item.itemId);
  const mine = all.filter((p) => p.account === owner && isCopy(p.id));
  return mine.every((p) => p.kind === "token" && p.standing === "done") && (mine.length > 0 || [...arrived].some((key) => key.startsWith(`${owner}|`) && isCopy(key.slice(owner.length + 1))));
};

/** A copy made here, for its own page while the server doesn't know the token. `standing` says whether it is shown. */
export const mintedHere = (all: readonly Purchase[], token: Token, account: string) =>
  all.find((p): p is Purchase & { kind: "token"; item: ItemLook } => p.kind === "token" && p.item !== undefined && p.account === account.toLowerCase() && keyOf(p) === keyOf(token));

/** What was confirmed of the token no longer tells how it is: another change of it was. */
export function forgetConfirmed(token: Token & { chainId?: number }): void {
  if (changes.delete(keyOf(token))) notify();
  forgetSent(token);
}

/** The reads have the sale that was confirmed. That it was sent away is the lists' to forget (`useSentAway`): theirs may be older. */
function forgetSale(token: Token): void {
  if (changes.delete(keyOf(token))) notify();
}

/** The token left the account, or its owner changed its sale: the purchase that brought it is over. */
export function forgetBought(token: Token & { chainId?: number }, account?: string): void {
  const its = (p: Purchase) =>
    p.kind === "token" && keyOf(p) === keyOf(token) && (token.chainId === undefined || p.chainId === token.chainId) && (account === undefined || p.account === account.toLowerCase());
  forgetPurchases(readPurchases().filter(its).map((p) => p.id));
}

const offSale = (row: OwnedToken): OwnedToken => ({ ...row, isOnSale: false, orderPriceWei: undefined, tradeId: undefined, legacyOrder: undefined });

/** The token as `row` tells it and what was confirmed since: `row` itself when it already has it. One given away, or bought by `viewer`, names no owner. */
export function withConfirmed(row: OwnedToken, viewer: string | null): OwnedToken {
  const listing = listingId(row.tradeId, row.legacyOrder?.id);
  const change = changes.get(keyOf(row));
  if (leftHere(readSent(), row, row.owner)) return { ...offSale(row), owner: "" };
  if (change && change.owner === row.owner.toLowerCase() && Date.now() - change.at < CONFIRMED_FOR_MS) {
    if (row.tradeId?.toLowerCase() === change.tradeId.toLowerCase()) return row;
    return { ...offSale(row), isOnSale: true, orderPriceWei: change.wei.toString(), tradeId: change.tradeId };
  }
  const bought = viewer ? boughtHere(readPurchases(), row, viewer) : undefined;
  if (bought && bought.account !== row.owner.toLowerCase()) return { ...offSale(row), owner: "" };
  return listing && cancelled.has(listing.toLowerCase()) ? offSale(row) : row;
}

/**
 * The token's row with what was confirmed of it. While they differ the token is read again, more and more apart, and
 * `onAgreed` gets the first answer that has the change: from there on, what the reads say stands.
 */
export function useConfirmed(row: OwnedToken | null, viewer: string | null, read: (row: OwnedToken) => Promise<OwnedToken | null>, onAgreed: (row: OwnedToken) => void): { row: OwnedToken | null; changed: boolean } {
  const seen = useSyncExternalStore(subscribe, () => version, () => version);
  // `seen`: what was confirmed is read outside React.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shown = useMemo(() => (row ? withConfirmed(row, viewer) : null), [row, viewer, seen]);
  const changed = shown !== row;
  const calls = useRef({ row, viewer, read, onAgreed });
  calls.current = { row, viewer, read, onAgreed };
  useEffect(() => {
    if (row && !changed) forgetSale(row);
  }, [row, changed]);
  useEffect(() => {
    if (!changed) return;
    const until = Date.now() + CONFIRMED_FOR_MS;
    let wait = FIRST_READ_MS;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const later = () => {
      timer = setTimeout(async () => {
        const asked = calls.current;
        const next = asked.row && (await asked.read(asked.row).catch(() => null));
        if (!live) return;
        // An answer about another token, or for whoever was here before, says nothing of the one on screen.
        const same = next && calls.current.row && tokenKey(next) === tokenKey(calls.current.row) && asked.viewer === calls.current.viewer;
        if (same && withConfirmed(next, calls.current.viewer) === next) {
          forgetSale(next);
          return calls.current.onAgreed(next);
        }
        // Nothing was read that has it in all that time: what the reads say stands, but for a listing taken down here, off sale
        // for good.
        if (Date.now() >= until) return void (calls.current.row && forgetSale(calls.current.row));
        wait = Math.min(wait * 2, LAST_READ_MS);
        later();
      }, wait);
    };
    later();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [changed, seen]);
  return { row: shown, changed };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function resetConfirmedForTests(): void {
  changes.clear();
  cancelled.clear();
  buying.clear();
  followed.clear();
  arrived.clear();
  writePurchases([]);
  purchases = null;
  writeSent([]);
  sentAway = null;
  writeRented([]);
  rentedHere = null;
  itemsListed = NO_ITEMS;
  writeEnded([]);
  discountsEnded = null;
  holder = undefined;
}
