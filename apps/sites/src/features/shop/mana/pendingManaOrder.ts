// The card order a Buy MANA or Buy ETH dialog left on its way, kept in this browser so the page can go on following it
// after the dialog closes, across reloads and tabs: one record per wallet and currency, in localStorage. The dialog writes it when it starts
// following an order; whoever sees the order end (the dialog or the page's notice) removes it. Also: which surface of
// which tab reads the order (one per browser), and which Buy MANA dialogs are open on the page.

import { useEffect, useMemo, useSyncExternalStore } from "react";

import { TRANSAK_FOLLOW_MS, TRANSAK_MAX_BACKOFF_POLLS, isTransakOrderId, type TransakCurrency, type TransakNetwork } from "@shop/checkout/lib/transak";

import type { TransakFollowHint } from "./followTransakOrder";

/** The MANA record's key, before the wallet's lowercased address. */
export const PENDING_MANA_ORDER_PREFIX = "dcl-shop-buy-mana-pending:";

/**
 * The records' keys. The currency is in the key alone: a tab on an older build ignores a field it doesn't know, and would
 * read an ETH order as MANA, but it never looks at another key. No prefix starts with another: they are matched with
 * `startsWith`.
 */
const PENDING_PREFIX: Record<TransakCurrency, string> = { MANA: PENDING_MANA_ORDER_PREFIX, ETH: "dcl-shop-buy-eth-pending:" };

export type PendingManaOrder = {
  orderId: string;
  /** The network Transak was opened on; the node's read of the order says where the MANA lands. */
  network: TransakNetwork;
  /** When this order's follow started (epoch ms): the follow stops `TRANSAK_FOLLOW_MS` later, whoever follows it. */
  startedAt: number;
  /** The widget's failure or cancellation for this order, so a read still awaiting payment ends on it. */
  hint: TransakFollowHint;
};

/** One key per wallet and currency, whatever the case the entry spells the address in. */
export const pendingManaOrderKey = (account: string, currency: TransakCurrency = "MANA") => PENDING_PREFIX[currency] + account.toLowerCase();

/** The currency whose record `key` holds, or null for any other key. */
const currencyOfKey = (key: string): TransakCurrency | null =>
  key.startsWith(PENDING_PREFIX.MANA) ? "MANA" : key.startsWith(PENDING_PREFIX.ETH) ? "ETH" : null;

/** How long a record is kept past its follow window: a slow card payment can still deliver, or fail, in that time. */
export const PENDING_KEEP_MS = 24 * 60 * 60_000;

/** Whether `record` still says something at `now`: past its follow window it is read once each time a page shows it. */
export const isPendingManaOrderKept = (record: PendingManaOrder, now = Date.now()) => now < record.startedAt + PENDING_KEEP_MS;

/** Whether `record`'s follow window is still open at `now`. */
export const isPendingManaOrderLive = (record: PendingManaOrder, now = Date.now(), followMs = TRANSAK_FOLLOW_MS) =>
  now < record.startedAt + followMs;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * A stored record, or null for anything that isn't a well-formed one (a started time in the future, or an ETH order
 * anywhere but on Ethereum, included).
 */
export function parsePendingManaOrder(raw: string | null | undefined, now = Date.now(), currency: TransakCurrency = "MANA"): PendingManaOrder | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { v, orderId, network, startedAt, hint } = value as Record<string, unknown>;
  if (v !== 1 || !isTransakOrderId(orderId)) return null;
  if (network !== "ethereum" && (network !== "polygon" || currency === "ETH")) return null;
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt > now) return null;
  if (hint !== null && hint !== "failed" && hint !== "cancelled" && hint !== "closed") return null;
  return { orderId, network, startedAt, hint };
}

// Subscribers in this tab. `storage` events reach only the other tabs, so a write here notifies these directly.
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const fromAnotherTab = (event: StorageEvent) => {
    if (event.key === null || currencyOfKey(event.key) !== null) listener();
  };
  window.addEventListener("storage", fromAnotherTab);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", fromAnotherTab);
  };
}

function readRaw(account: string, currency: TransakCurrency): string | null {
  try {
    return storage()?.getItem(pendingManaOrderKey(account, currency)) ?? null;
  } catch {
    return null;
  }
}

/** `account`'s record, or null. */
export function readPendingManaOrder(account: string, currency: TransakCurrency = "MANA"): PendingManaOrder | null {
  return parsePendingManaOrder(readRaw(account, currency), Date.now(), currency);
}

/**
 * Keeps `record` as `account`'s order on its way, replacing any earlier one of that currency. Other records, of either
 * currency, kept for a day already (or that aren't well-formed) are swept on the way, and so are lapsed leases on reading an order (a tab closed
 * while it held one), so a wallet never signed into again leaves nothing behind. A browser that refuses storage keeps
 * nothing: the follow then lasts as long as the dialog.
 */
export function writePendingManaOrder(account: string, record: PendingManaOrder, currency: TransakCurrency = "MANA"): void {
  const store = storage();
  if (!store) return;
  const key = pendingManaOrderKey(account, currency);
  const raw = JSON.stringify({ v: 1, ...record });
  try {
    const now = Date.now();
    for (let index = store.length - 1; index >= 0; index -= 1) {
      const other = store.key(index);
      if (!other) continue;
      if (isFollowerKey(other)) {
        const lease = parseFollower(store.getItem(other));
        if (!lease || lease.until <= now) store.removeItem(other);
        continue;
      }
      const kind = currencyOfKey(other);
      if (other === key || kind === null) continue;
      const kept = parsePendingManaOrder(store.getItem(other), now, kind);
      if (!kept || !isPendingManaOrderKept(kept, now)) store.removeItem(other);
    }
    if (store.getItem(key) === raw) return;
    store.setItem(key, raw);
  } catch {
    return;
  }
  notify();
}

/**
 * Removes `account`'s record of that currency, and the lease on reading it. With `orderId`, only while the record is still that order's:
 * an order another tab started since is left alone.
 */
export function clearPendingManaOrder(account: string, orderId?: string, currency: TransakCurrency = "MANA"): void {
  const store = storage();
  if (!store) return;
  try {
    const key = pendingManaOrderKey(account, currency);
    const raw = store.getItem(key);
    if (raw === null) return;
    const record = parsePendingManaOrder(raw, Date.now(), currency);
    if (orderId !== undefined && record && record.orderId !== orderId) return;
    store.removeItem(key);
    store.removeItem(manaFollowerKey(account, currency));
  } catch {
    return;
  }
  notify();
}

/** The read leases' keys, before the wallet's lowercased address: a MANA and an ETH order are followed side by side. */
const FOLLOWER_PREFIX: Record<TransakCurrency, string> = { MANA: "dcl-shop-buy-mana-follower:", ETH: "dcl-shop-buy-eth-follower:" };

const isFollowerKey = (key: string) => key.startsWith(FOLLOWER_PREFIX.MANA) || key.startsWith(FOLLOWER_PREFIX.ETH);

/** One key per wallet and currency, as the record's. */
export const manaFollowerKey = (account: string, currency: TransakCurrency = "MANA") => FOLLOWER_PREFIX[currency] + account.toLowerCase();

/** Which surface of which tab reads a wallet's order, until when (epoch ms). `by` is null for a lease without one. */
type ManaFollower = { orderId: string; tab: string; by: ManaFollowerKind | null; until: number };

/** The surfaces that follow an order: the Buy MANA dialog, and the page's notice once the dialog closed. */
type ManaFollowerKind = "dialog" | "notice";

/** How often the notice reads an order on its way: a third of the dialog's pace, since nobody is watching a spinner. */
export const PENDING_POLL_MS = 15_000;

/** This page, as the lease names it. */
const THIS_TAB = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/**
 * The furthest any follower's lease reaches. A follower holds it for a read and, as it schedules the next one, renews it
 * for that wait plus a poll (`followTransakOrder`'s `keep`). The longest wait is `TRANSAK_MAX_BACKOFF_POLLS` polls of the
 * slower poll, the notice's 15 s (the dialog's is 5 s), so no lease is set more than 13 such polls ahead. One more poll
 * leaves room for a clock set back a little. Leases are set before a read or after it, never stretched across one, so a
 * read's own length adds nothing.
 */
export const MANA_FOLLOWER_MAX_HOLD_MS = (TRANSAK_MAX_BACKOFF_POLLS + 2) * PENDING_POLL_MS;

/**
 * Whether a lease still binds: it hasn't lapsed, and it doesn't reach further than any follower's can. One that does
 * was taken before the clock was set back, and trusting it would keep every notice waiting on a follower that may be
 * gone. The bound is the same for every surface: a notice's short hold must not void a dialog's or a backing-off
 * notice's longer one.
 */
function isLiveLease(held: ManaFollower, now: number): boolean {
  return held.until > now && held.until <= now + MANA_FOLLOWER_MAX_HOLD_MS;
}

function parseFollower(raw: string | null): ManaFollower | null {
  if (!raw) return null;
  try {
    const { orderId, tab, by, until } = JSON.parse(raw) as Record<string, unknown>;
    if (typeof orderId !== "string" || typeof tab !== "string" || typeof until !== "number") return null;
    return { orderId, tab, by: by === "dialog" || by === "notice" ? by : null, until };
  } catch {
    return null;
  }
}

/**
 * Whether this tab's dialog or notice may read `account`'s order `orderId` now. If so, it takes the browser's lease on
 * reading it (or renews its own) for `holdMs`. One surface reads an order per browser, so two windows never both see it
 * end and both open an end dialog. A dialog takes the lease from anyone, since the buyer is watching it. A notice yields
 * while another tab holds a live lease on the order, and takes it once that lease lapses (that tab closed, or stopped
 * following). A lease is one surface's of one tab: a notice yields to any other, its own tab's dialog included. A
 * browser that refuses storage can't share a lease: there each follower reads.
 */
export function claimManaFollow(
  account: string,
  orderId: string,
  by: ManaFollowerKind,
  holdMs: number,
  { tab = THIS_TAB, now = Date.now(), currency = "MANA" }: { tab?: string; now?: number; currency?: TransakCurrency } = {},
): boolean {
  const store = storage();
  if (!store) return true;
  try {
    const key = manaFollowerKey(account, currency);
    const held = parseFollower(store.getItem(key));
    const own = held !== null && held.tab === tab && held.by === by;
    if (by === "notice" && held && held.orderId === orderId && !own && isLiveLease(held, now)) return false;
    store.setItem(key, JSON.stringify({ orderId, tab, by, until: now + holdMs }));
  } catch {
    return true;
  }
  return true;
}

/**
 * Gives up `by`'s lease on `account`'s order `orderId`, if this tab's `by` holds it: another tab's notice may read at
 * once. Only the surface that holds a lease gives it up: a notice that stops as its tab's dialog opens leaves the
 * dialog's fresh lease alone, so no other window reads while that dialog follows.
 */
export function releaseManaFollow(account: string, orderId: string, by: ManaFollowerKind, { tab = THIS_TAB, currency = "MANA" }: { tab?: string; currency?: TransakCurrency } = {}): void {
  const store = storage();
  if (!store) return;
  try {
    const key = manaFollowerKey(account, currency);
    const held = parseFollower(store.getItem(key));
    if (held && held.orderId === orderId && held.tab === tab && held.by === by) store.removeItem(key);
  } catch {
    return;
  }
}

/**
 * Whether this tab's `by` still holds the lease on `account`'s order `orderId`, without taking it. A follower asks after
 * a read, before it acts on an end: if its lease lapsed while it read and another surface took it, that one acts. A
 * browser that refuses storage shares no lease, so there every follower holds its own.
 */
export function holdsManaFollow(account: string, orderId: string, by: ManaFollowerKind, { tab = THIS_TAB, currency = "MANA" }: { tab?: string; currency?: TransakCurrency } = {}): boolean {
  const store = storage();
  if (!store) return true;
  try {
    const held = parseFollower(store.getItem(manaFollowerKey(account, currency)));
    return held !== null && held.orderId === orderId && held.tab === tab && held.by === by;
  } catch {
    return true;
  }
}

/**
 * `account`'s record of that currency as it changes, in this tab and in others. A stored value that isn't a well-formed record is
 * removed. The window isn't checked here: whoever shows the record decides what a passed window means.
 */
export function usePendingManaOrder(account: string | null, currency: TransakCurrency = "MANA"): PendingManaOrder | null {
  const raw = useSyncExternalStore(
    subscribe,
    () => (account ? readRaw(account, currency) : null),
    () => null,
  );
  const record = useMemo(() => parsePendingManaOrder(raw, Date.now(), currency), [raw, currency]);
  useEffect(() => {
    if (account && raw !== null && record === null) clearPendingManaOrder(account, undefined, currency);
  }, [account, raw, record, currency]);
  return record;
}

// The Buy MANA and Buy ETH dialogs open on this page. While one is, it follows its own order, so the page's notice
// doesn't; and neither currency's end opens over it.
let openDialogs = 0;
const dialogListeners = new Set<() => void>();
const notifyDialogs = () => dialogListeners.forEach((listener) => listener());

/** Counts the calling dialog as open while it is mounted. */
export function useCountedBuyManaDialog(): void {
  useEffect(() => {
    openDialogs += 1;
    notifyDialogs();
    return () => {
      openDialogs -= 1;
      notifyDialogs();
    };
  }, []);
}

/** Whether any Buy MANA dialog is open on the page. */
export function useBuyManaDialogOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      dialogListeners.add(listener);
      return () => dialogListeners.delete(listener);
    },
    () => openDialogs > 0,
    () => false,
  );
}
