// The card order a Buy MANA dialog left on its way, kept in this browser so the page can go on following it after the
// dialog closes, across reloads and tabs: one record per wallet, in localStorage. The dialog writes it when it starts
// following an order; whoever sees the order end (the dialog or the page's notice) removes it. Also: which Buy MANA
// dialogs are open on the page, since only one surface may follow an order at a time.

import { useEffect, useMemo, useSyncExternalStore } from "react";

import { TRANSAK_FOLLOW_MS, isTransakOrderId, type TransakNetwork } from "@shop/checkout/lib/transak";

import type { TransakFollowHint } from "./followTransakOrder";

/** The record's key, before the wallet's lowercased address. */
export const PENDING_MANA_ORDER_PREFIX = "dcl-shop-buy-mana-pending:";

export type PendingManaOrder = {
  orderId: string;
  /** The network Transak was opened on; the node's read of the order says where the MANA lands. */
  network: TransakNetwork;
  /** When this order's follow started (epoch ms): the follow stops `TRANSAK_FOLLOW_MS` later, whoever follows it. */
  startedAt: number;
  /** The widget's failure or cancellation for this order, so a read still awaiting payment ends on it. */
  hint: TransakFollowHint;
};

/** One key per wallet, whatever the case the entry spells the address in. */
export const pendingManaOrderKey = (account: string) => PENDING_MANA_ORDER_PREFIX + account.toLowerCase();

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

/** A stored record, or null for anything that isn't a well-formed one (a started time in the future included). */
export function parsePendingManaOrder(raw: string | null | undefined, now = Date.now()): PendingManaOrder | null {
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
  if (network !== "ethereum" && network !== "polygon") return null;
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
    if (event.key === null || event.key.startsWith(PENDING_MANA_ORDER_PREFIX)) listener();
  };
  window.addEventListener("storage", fromAnotherTab);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", fromAnotherTab);
  };
}

function readRaw(account: string): string | null {
  try {
    return storage()?.getItem(pendingManaOrderKey(account)) ?? null;
  } catch {
    return null;
  }
}

/** `account`'s record, or null. */
export function readPendingManaOrder(account: string): PendingManaOrder | null {
  return parsePendingManaOrder(readRaw(account));
}

/**
 * Keeps `record` as `account`'s order on its way, replacing any earlier one. Records of other wallets whose window has
 * passed (or that aren't well-formed) are swept on the way, so a wallet never signed into again leaves nothing behind.
 * A browser that refuses storage keeps nothing: the follow then lasts as long as the dialog.
 */
export function writePendingManaOrder(account: string, record: PendingManaOrder): void {
  const store = storage();
  if (!store) return;
  const key = pendingManaOrderKey(account);
  const raw = JSON.stringify({ v: 1, ...record });
  try {
    const now = Date.now();
    for (let index = store.length - 1; index >= 0; index -= 1) {
      const other = store.key(index);
      if (!other || other === key || !other.startsWith(PENDING_MANA_ORDER_PREFIX)) continue;
      const kept = parsePendingManaOrder(store.getItem(other), now);
      if (!kept || !isPendingManaOrderLive(kept, now)) store.removeItem(other);
    }
    if (store.getItem(key) === raw) return;
    store.setItem(key, raw);
  } catch {
    return;
  }
  notify();
}

/**
 * Removes `account`'s record. With `orderId`, only while the record is still that order's: an order another tab
 * started since is left alone.
 */
export function clearPendingManaOrder(account: string, orderId?: string): void {
  const store = storage();
  if (!store) return;
  try {
    const key = pendingManaOrderKey(account);
    const raw = store.getItem(key);
    if (raw === null) return;
    const record = parsePendingManaOrder(raw);
    if (orderId !== undefined && record && record.orderId !== orderId) return;
    store.removeItem(key);
  } catch {
    return;
  }
  notify();
}

/**
 * `account`'s record as it changes, in this tab and in others. A stored value that isn't a well-formed record is
 * removed. The window isn't checked here: whoever shows the record decides what a passed window means.
 */
export function usePendingManaOrder(account: string | null): PendingManaOrder | null {
  const raw = useSyncExternalStore(
    subscribe,
    () => (account ? readRaw(account) : null),
    () => null,
  );
  const record = useMemo(() => parsePendingManaOrder(raw), [raw]);
  useEffect(() => {
    if (account && raw !== null && record === null) clearPendingManaOrder(account);
  }, [account, raw, record]);
  return record;
}

// The Buy MANA dialogs open on this page. While one is, it follows its own order, so the page's notice doesn't.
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
