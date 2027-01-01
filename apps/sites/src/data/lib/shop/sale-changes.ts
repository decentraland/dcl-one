// What Create did to an item's sale, for My Store in this browser's other tabs: its reads can answer from before it for a while.
// It only says what to wait for. What My Store shows is always what the Shop answers.
import { useMemo, useSyncExternalStore } from "react";

/** `sale`: how the item is on sale now (`saleOf`). Public facts only. */
type SaleChange = { account: string; contractAddress: string; itemId: string; sale: string; at: number };
const KEY = "dcl-shop-sale-changes:v1";
/** Whether it is still waited for. Past two minutes, the usual reads are enough. */
export const isWaited = ({ at }: { at: number }): boolean => Date.now() - at < 2 * 60_000;

/** A sale in one word: a listing in Credits by its id, one in MANA by its price, or none. */
export const saleOf = (sale: { tradeId?: string; manaWei?: string | bigint } | null | undefined): string =>
  !sale ? "off" : sale.manaWei !== undefined ? `mana:${sale.manaWei}` : `credits:${sale.tradeId}`;

/** `use` of this browser's storage, or null where it can't be used: My Store then reads as it always does. */
function stored<T>(use: () => T): T | null {
  try {
    return use();
  } catch {
    return null;
  }
}
const kept = () => stored(() => localStorage.getItem(KEY));
const parse = (raw: string | null) => stored(() => (JSON.parse(raw ?? "[]") as SaleChange[]).filter(isWaited)) ?? [];

/** `account` changed how the item is on sale, and it is confirmed. */
export function saleChanged(account: string, contractAddress: string, itemId: string, sale: string): void {
  const change = { account: account.toLowerCase(), contractAddress: contractAddress.toLowerCase(), itemId, sale, at: Date.now() };
  const others = parse(kept()).filter((c) => c.contractAddress !== change.contractAddress || c.itemId !== itemId);
  stored(() => localStorage.setItem(KEY, JSON.stringify([...others, change])));
}

export const forgetSaleChanges = () => stored(() => localStorage.removeItem(KEY));

function subscribe(listener: () => void): () => void {
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

export function useSaleChanges(): SaleChange[] {
  const raw = useSyncExternalStore(subscribe, kept, () => null);
  return useMemo(() => parse(raw), [raw]);
}
