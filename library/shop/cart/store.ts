// from: shop@94584a5c:app/src/store/cart.ts
// Each account keeps its cart and checkout progress. Signing in adopts the anonymous lines with their
// payment choice cleared and the price they saw kept. Switching accounts restores the new account's own cart and checkout.
// A line stores what identifies the listing and a rendering snapshot, never a price authority.

import { ANONYMOUS, CART_KEY_PREFIX, CHECKOUT_KEY_PREFIX } from "../checkout/persistenceKeys";

import { assetKey, parseAssetId, type AssetId } from "../model/asset";
import {
  type CartLine,
  type CartLineDisplay,
  type CartListingRef,
  type CartProvenance,
  type PurchaseOffer,
  type PurchaseState,
  offerQuote,
} from "../model/purchase";
import { decodePaymentMethod, decodePurchaseOffer, encodePurchaseOffer } from "../model/wire";
import type { PaymentMethod } from "../model/settlement";
import { creditRequestId, creditsAsked, forgetCreditRequest } from "./creditRequest";
import { applyEvent, groupUnderWay, inFlightElsewhere, movedElsewhere, newCheckout, startedElsewhere, type GroupEvent } from "./machine";
import type { CartGroup } from "./partition";

import type { CartStorage } from "./storage";
export type { CartStorage } from "./storage";

export type CartSnapshot = {
  /** Lowercase active account, or null when signed out. */
  account: string | null;
  lines: CartLine[];
  checkout: PurchaseState | null;
};

export type CartAddInput = {
  asset: AssetId;
  listing?: CartListingRef;
  display: CartLineDisplay;
  provenance?: CartProvenance;
  quantity?: number;
  /** Remaining supply of a mint, when known: the most units a line may hold. */
  available?: number | null;
  /** The server offer the buyer was shown when adding, for the review's price comparison. */
  seen?: PurchaseOffer | null;
};

export type CartStore = {
  getSnapshot(): CartSnapshot;
  getServerSnapshot(): CartSnapshot;
  subscribe(listener: () => void): () => void;
  scopeTo(account: string | null): void;
  add(input: CartAddInput): CartLine;
  remove(id: string): void;
  removeLines(ids: readonly string[]): void;
  setQuantity(id: string, quantity: number, available?: number | null): void;
  increment(id: string, available?: number | null): void;
  decrement(id: string): void;
  setMethod(id: string, method: PaymentMethod | null): void;
  markSeen(id: string, offer: PurchaseOffer | null): void;
  clear(): void;
  restore(lines: CartLine[]): void;
  /** `checkoutId`: what names the buyer's confirmation on each of its groups. */
  startCheckout(groups: CartGroup[], checkoutId?: string): PurchaseState;
  dispatch(keyId: string, event: GroupEvent): PurchaseState;
  replaceCheckout(state: PurchaseState | null): void;
  /**
   * Whether another page bought from the stored cart, or has a purchase in flight there that this page doesn't follow as it
   * stands, or took one of `lineIds` out of it. Read before anything that pays, so two tabs never pay for one cart twice.
   */
  changedElsewhere(lineIds?: readonly string[]): boolean;
  /**
   * The lines that a checkout of this cart is paying or bought, as this page holds it and as it is stored now: another page may
   * have started it, or ended one this page still shows as being authorized. One of them taken out would leave its purchase
   * with no line to follow.
   */
  linesUnderWay(): ReadonlySet<string>;
  /** Takes the stored cart and checkout when `changedElsewhere`, and says whether it did. */
  syncCheckout(lineIds?: readonly string[]): boolean;
  /** Takes the stored cart and checkout, whatever this page holds. */
  takeStored(): void;
  /**
   * `takeStored`, when another page wrote a checkout since this one last read or wrote it. Not when that page closed one, which
   * this page still has to end with its receipt, nor when this page's own write failed.
   */
  takeMoved(): void;
  /** Whether storage holds the checkout exactly as this page does: what a reload would find. */
  checkoutKept(): boolean;
  /**
   * Whether an earlier try of one of `lineIds` by this account may have been sent, its result unknown (`GroupFailure.maybeSent`).
   * Known for as long as this page lives, and after a reload while the checkout that holds that failure is still stored.
   */
  maybeSent(lineIds: readonly string[]): boolean;
  /**
   * The id to ask for the group's credit under (cart/creditRequest): the last one, after an answer that never came, or
   * `newId`'s. `forget`: its credit came back, or none is held, so it is not asked under again.
   */
  creditRequest(group: CartGroup, lines: string, cents: number, newId: () => string): { id: string; forget(): void };
  /** What the credits asked for these groups and not yet back charge together: Credits the node holds up to it still pay for a new try. */
  creditsAsked(groups: CartGroup[]): number;
};

const EMPTY: CartSnapshot = Object.freeze({ account: null, lines: [], checkout: null }) as CartSnapshot;

/** The stable key of a line: the asset plus the listing it buys. */
export function cartLineId(asset: AssetId, listing: CartListingRef = {}): string {
  const via = listing.tradeId ?? listing.orderId ?? listing.rentalId ?? listing.name ?? listing.acquisition ?? "trade";
  return `${assetKey(asset)}|${via}`;
}

function isMint(line: Pick<CartLine, "asset">): boolean {
  return line.asset.token.kind === "item";
}

function cap(quantity: number, available: number | null | undefined): number {
  const max = typeof available === "number" && available >= 1 ? available : Infinity;
  const n = Math.max(1, Math.min(Math.floor(quantity), max));
  return Number.isFinite(n) ? n : 1;
}

function encodeLine(line: CartLine): unknown {
  return { ...line, seen: line.seen ? encodePurchaseOffer(line.seen) : null };
}

function decodeLine(value: unknown): CartLine | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const asset = parseAssetId(v.asset);
  const display = v.display as CartLineDisplay | undefined;
  if (!asset || typeof v.id !== "string" || !display || typeof display.name !== "string") return null;
  const method = v.method === null || v.method === undefined ? null : decodePaymentMethod(v.method);
  if (v.method != null && method === null) return null;
  const quantity = typeof v.quantity === "number" && Number.isFinite(v.quantity) ? v.quantity : 1;
  return {
    id: v.id,
    asset,
    quantity: isMint({ asset }) ? Math.max(1, Math.floor(quantity)) : 1,
    method,
    listing: (v.listing as CartListingRef | undefined) ?? {},
    display,
    provenance: (v.provenance as CartProvenance | undefined) ?? {},
    seen: v.seen ? decodePurchaseOffer(v.seen) : null,
    addedAt: typeof v.addedAt === "number" ? v.addedAt : 0,
    ...(typeof v.available === "number" && Number.isFinite(v.available) ? { available: v.available } : {}),
  };
}

function parseLines(raw: string | null): CartLine[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as { version?: number; lines?: unknown[] }) : null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.lines)) return [];
    const lines: CartLine[] = [];
    const seen = new Set<string>();
    for (const raw of parsed.lines) {
      const line = decodeLine(raw);
      if (line && !seen.has(line.id)) {
        seen.add(line.id);
        lines.push(line);
      }
    }
    return lines;
  } catch {
    return [];
  }
}

/** The checkout `storage` holds for `account` (lowercase), if one can be read. */
export function readCheckout(storage: CartStorage | null, account: string | null): PurchaseState | null {
  if (!storage || !account) return null;
  try {
    const raw = storage.getItem(CHECKOUT_KEY_PREFIX + account);
    const parsed = raw ? (JSON.parse(raw) as PurchaseState) : null;
    return parsed && parsed.account === account && Array.isArray(parsed.groups) ? parsed : null;
  } catch {
    return null;
  }
}

/** `onSpent`: told the credits of a group once its purchase is confirmed. It only takes note: nothing here reads it back. */
export type CartStoreOptions = { storage: () => CartStorage | null; now?: () => number; onSpent?: (account: string, creditIds: readonly string[]) => void };

export function createCartStore(opts: CartStoreOptions): CartStore {
  const storage = opts.storage;
  const now = opts.now ?? Date.now;
  const listeners = new Set<() => void>();
  let snapshot: CartSnapshot | null = null;
  /** The stored lines as this page last read or wrote them. */
  let known: string | null = null;
  /** The stored checkout as this page last read or wrote it. */
  let knownCheckout: string | null = null;
  /** The lines a try of may have been sent, each with its account: the checkout that says so is replaced by the next try. */
  const unsettled = new Set<string>();
  const lineOf = (account: string | null, id: string) => `${account ?? ANONYMOUS}:${id}`;

  const cartKey = (account: string | null) => CART_KEY_PREFIX + (account ?? ANONYMOUS);

  /** The stored lines of `account`; undefined when they can't be read. */
  function rawLines(account: string | null): string | null | undefined {
    try {
      return storage()?.getItem(cartKey(account));
    } catch {
      return undefined;
    }
  }

  function loadLines(account: string | null): CartLine[] {
    known = rawLines(account) ?? null;
    return parseLines(known);
  }

  /** Whether another page wrote the lines since this one last read or wrote them. */
  function linesMoved(account: string | null): boolean {
    const raw = rawLines(account);
    return raw !== undefined && raw !== known;
  }

  /** The stored checkout of `account`; undefined when it can't be read. */
  function rawCheckout(account: string | null): string | null | undefined {
    try {
      return account ? storage()?.getItem(CHECKOUT_KEY_PREFIX + account) : undefined;
    } catch {
      return undefined;
    }
  }

  function loadCheckout(account: string | null): PurchaseState | null {
    knownCheckout = rawCheckout(account) ?? null;
    return readCheckout(storage(), account);
  }

  function current(): CartSnapshot {
    if (!snapshot) snapshot = { account: null, lines: loadLines(null), checkout: null };
    return snapshot;
  }

  /** The cart, with the lines as another page left them when it wrote them since. */
  function latest(): CartSnapshot {
    const s = current();
    if (linesMoved(s.account)) commit({ ...s, lines: loadLines(s.account) }, false);
    return current();
  }

  function persist(next: CartSnapshot, prev: CartSnapshot | null) {
    const s = storage();
    if (!s) return;
    try {
      // Only what this page changed: another page may have bought the lines it still shows.
      if (next.lines !== prev?.lines || next.account !== prev.account) {
        const raw = next.lines.length > 0 ? JSON.stringify({ version: 1, lines: next.lines.map(encodeLine) }) : null;
        if (raw === null) s.removeItem(cartKey(next.account));
        else s.setItem(cartKey(next.account), raw);
        known = raw;
      }
      // Never over a purchase another page has in flight: its record is what keeps that purchase from being paid twice.
      if (next.account && next.checkout !== prev?.checkout && !inFlightElsewhere(readCheckout(s, next.account), prev?.checkout ?? null)) {
        const raw = next.checkout ? JSON.stringify(next.checkout) : null;
        if (raw === null) s.removeItem(CHECKOUT_KEY_PREFIX + next.account);
        else s.setItem(CHECKOUT_KEY_PREFIX + next.account, raw);
        knownCheckout = raw;
      }
    } catch {
      // Storage full or blocked: the cart still works for this page.
    }
  }

  function commit(next: CartSnapshot, save = true) {
    const prev = snapshot;
    for (const g of prev?.checkout?.groups ?? []) if (g.failure?.maybeSent) for (const id of g.lineIds) unsettled.add(lineOf(prev!.account, id));
    snapshot = next;
    if (save) persist(next, prev);
    for (const listener of listeners) listener();
  }

  function update(fn: (lines: CartLine[]) => CartLine[]) {
    const s = latest();
    const lines = fn(s.lines);
    const same = lines.length === s.lines.length && lines.every((l, i) => l === s.lines[i]);
    if (!same) commit({ ...s, lines });
  }

  const store: CartStore = {
    getSnapshot: current,
    getServerSnapshot: () => EMPTY,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    scopeTo(account) {
      const next = account ? account.toLowerCase() : null;
      const s = current();
      if (next === s.account) return;
      const st = storage();
      let lines = loadLines(next);
      if (s.account === null && next !== null && s.lines.length > 0) {
        // The seen offer stays, on a line the account had saved too, so a price that moved during the sign-in is shown as a
        // change; it was quoted for a visitor, so it is never recent enough to stand in for this account's own (`seenRecently`).
        const visited = new Map(s.lines.map((l) => [l.id, { ...l, method: null, seen: l.seen && { ...l.seen, quotedAt: 0 } }]));
        lines = lines.map((l) => {
          const seen = visited.get(l.id)?.seen;
          visited.delete(l.id);
          // A visitor's offer may have no quote for the way this line is set to pay: then its own is the one to compare.
          return seen && (!l.method || offerQuote(seen, l.method)) ? { ...l, seen } : l;
        });
        lines = [...lines, ...visited.values()];
        try {
          st?.removeItem(cartKey(null));
        } catch {
          // ignore
        }
      }
      commit({ account: next, lines, checkout: loadCheckout(next) }, next !== null);
    },
    add(input) {
      const listing = input.listing ?? {};
      const id = cartLineId(input.asset, listing);
      const existing = latest().lines.find((l) => l.id === id);
      if (existing) {
        if (isMint(existing)) {
          store.setQuantity(id, existing.quantity + (input.quantity ?? 1), input.available);
          // The newest stock the buyer saw is the drawer's cap from now on.
          const available = input.available;
          if (typeof available === "number" && available !== existing.available) update((lines) => lines.map((l) => (l.id === id ? { ...l, available } : l)));
        }
        return current().lines.find((l) => l.id === id)!;
      }
      const line: CartLine = {
        id,
        asset: input.asset,
        quantity: input.asset.token.kind === "item" ? cap(input.quantity ?? 1, input.available) : 1,
        method: null,
        listing,
        display: input.display,
        provenance: input.provenance ?? {},
        seen: input.seen ?? null,
        addedAt: now(),
        ...(typeof input.available === "number" ? { available: input.available } : {}),
      };
      update((lines) => [...lines, line]);
      return line;
    },
    remove(id) {
      update((lines) => (lines.some((l) => l.id === id) ? lines.filter((l) => l.id !== id) : lines));
    },
    removeLines(ids) {
      const drop = new Set(ids);
      update((lines) => (lines.some((l) => drop.has(l.id)) ? lines.filter((l) => !drop.has(l.id)) : lines));
    },
    setQuantity(id, quantity, available) {
      update((lines) =>
        lines.map((l) => (l.id === id && isMint(l) && cap(quantity, available) !== l.quantity ? { ...l, quantity: cap(quantity, available) } : l)),
      );
    },
    increment(id, available) {
      const line = latest().lines.find((l) => l.id === id);
      if (line) store.setQuantity(id, line.quantity + 1, available);
    },
    decrement(id) {
      const line = latest().lines.find((l) => l.id === id);
      if (line && line.quantity > 1) store.setQuantity(id, line.quantity - 1);
    },
    setMethod(id, method) {
      update((lines) => lines.map((l) => (l.id === id && l.method !== method ? { ...l, method } : l)));
    },
    markSeen(id, offer) {
      update((lines) => lines.map((l) => (l.id === id ? { ...l, seen: offer } : l)));
    },
    clear() {
      const s = current();
      commit({ ...s, lines: [] });
    },
    restore(lines) {
      if (latest().lines.length === 0 && lines.length > 0) update(() => lines.map((l) => ({ ...l })));
    },
    startCheckout(groups, checkoutId) {
      const s = current();
      if (!s.account) throw new Error("a checkout needs a signed-in account");
      // Never before what is stored, so that each change from here is later than it: should they not be saved, they are still
      // told for the newer.
      const stored = readCheckout(storage(), s.account)?.groups ?? [];
      const checkout = newCheckout(s.account, groups, Math.max(now(), ...stored.map((g) => g.updatedAt)), undefined, checkoutId);
      commit({ ...s, checkout });
      return checkout;
    },
    dispatch(keyId, event) {
      const s = current();
      if (!s.checkout) throw new Error("no checkout in progress");
      const group = s.checkout.groups.find((g) => g.keyId === keyId);
      const lineIds = group?.lineIds ?? [];
      // How a later try ends says nothing of the one before it, except that it was bought.
      const kept: GroupEvent = event.type === "failed" && store.maybeSent(lineIds) ? { ...event, failure: { ...event.failure, maybeSent: true } } : event;
      const checkout = applyEvent(s.checkout, keyId, kept, now());
      commit({ ...s, checkout });
      if (event.type === "confirmed") {
        for (const id of lineIds) unsettled.delete(lineOf(s.account, id));
        if (s.account && group?.creditIds?.length) {
          try {
            opts.onSpent?.(s.account, group.creditIds);
          } catch {
            // It is confirmed, whatever its caller made of it.
          }
        }
      }
      return checkout;
    },
    replaceCheckout(state) {
      const s = current();
      if (state && state.account !== s.account) throw new Error("a checkout belongs to its own account");
      commit({ ...s, checkout: state });
    },
    changedElsewhere(lineIds = []) {
      const { account, lines, checkout } = current();
      const stored = readCheckout(storage(), account);
      const kept = new Set((linesMoved(account) ? parseLines(rawLines(account) ?? null) : lines).map((l) => l.id));
      return startedElsewhere(stored, checkout) || movedElsewhere(stored, checkout) || lineIds.some((id) => !kept.has(id));
    },
    linesUnderWay() {
      const { account, checkout } = current();
      const stored = readCheckout(storage(), account)?.groups ?? [];
      const readable = rawLines(account) !== undefined;
      // Each group as it was last left, by whichever page. One no longer stored was given up, unless it was sent.
      const mine = (checkout?.groups ?? []).filter((m) => {
        const kept = stored.find((g) => g.keyId === m.keyId);
        return kept ? kept.updatedAt < m.updatedAt : m.status !== "authorizing" || !readable;
      });
      return new Set([...mine, ...stored].filter(groupUnderWay).flatMap((g) => g.lineIds));
    },
    syncCheckout(lineIds) {
      if (!store.changedElsewhere(lineIds)) return false;
      store.takeStored();
      return true;
    },
    takeStored() {
      const s = current();
      // Storage that can't be read says nothing of another page: this one's copy is all there is.
      if (rawLines(s.account) === undefined) return;
      const lines = linesMoved(s.account) ? loadLines(s.account) : s.lines;
      commit({ ...s, lines, checkout: loadCheckout(s.account) }, false);
    },
    takeMoved() {
      const raw = rawCheckout(current().account);
      if (raw && raw !== knownCheckout) store.takeStored();
    },
    checkoutKept() {
      const { account, checkout } = current();
      return !!checkout && rawCheckout(account) === JSON.stringify(checkout);
    },
    maybeSent(lineIds) {
      const { account, checkout } = current();
      const said = new Set((checkout?.groups ?? []).filter((g) => g.failure?.maybeSent).flatMap((g) => g.lineIds));
      return lineIds.some((id) => said.has(id) || unsettled.has(lineOf(account, id)));
    },
    creditRequest(group, lines, cents, newId) {
      const { account } = current();
      if (!account) return { id: newId(), forget: () => {} };
      const id = creditRequestId(storage(), account, group, lines, cents, newId, now());
      return { id, forget: () => forgetCreditRequest(storage(), account, group.keyId, id) };
    },
    creditsAsked(groups) {
      const { account } = current();
      return account ? creditsAsked(storage(), account, groups, now()) : 0;
    },
  };
  return store;
}
