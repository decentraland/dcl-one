// The credits whose purchase this browser saw go through. The node lists a credit as on hold until its index reads the
// transaction that spent it, which takes a while: meanwhile the Shop doesn't show as held what was already spent. For
// display only: what a purchase may spend is always the node's own balance.

import type { CartStorage } from "../cart/storage";
import { SPENT_CREDITS_KEY_PREFIX } from "../checkout/persistenceKeys";
import type { HeldCredits } from "./credits";

/** How many are kept per account: the node drops each within minutes, and an id never comes back. */
const KEPT = 50;

const listeners = new Set<() => void>();
/** What this page noted, by account: all there is where storage is blocked. */
const noted = new Map<string, string[]>();

function parse(raw: string | null): string[] {
  try {
    const ids: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function stored(storage: CartStorage | null, account: string): string[] {
  try {
    return parse(storage?.getItem(SPENT_CREDITS_KEY_PREFIX + account) ?? null);
  } catch {
    return [];
  }
}

/** Takes note that `account`'s purchase paid with these credits went through. Never throws: a purchase doesn't depend on it. */
export function noteSpentCredits(storage: CartStorage | null, account: string, creditIds: readonly string[]): void {
  const key = account.toLowerCase();
  const ids = [...new Set([...stored(storage, key), ...(noted.get(key) ?? []), ...creditIds.map((id) => id.toLowerCase())])].slice(-KEPT);
  noted.set(key, ids);
  try {
    storage?.setItem(SPENT_CREDITS_KEY_PREFIX + key, JSON.stringify(ids));
  } catch {
    // Storage full or blocked: known to this page alone.
  }
  for (const listener of listeners) listener();
}

/** The credits noted for `account`, as one string that changes only when they do. */
export function spentCredits(storage: CartStorage | null, account: string | null | undefined): string {
  if (!account) return "[]";
  const key = account.toLowerCase();
  return JSON.stringify([...new Set([...stored(storage, key), ...(noted.get(key) ?? [])])]);
}

export function subscribeSpentCredits(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** What the Shop shows as on hold. No `cents`: it is not an amount to reckon with. */
export type ShownHeldCredits = Omit<HeldCredits, "cents">;

/** `held` without the purchases paid with one of `spent` (as `spentCredits` answers it), each told by its credit's id; undefined when none is left. */
export function heldWithoutSpent(held: HeldCredits | undefined, spent: string): ShownHeldCredits | undefined {
  if (!held) return undefined;
  const ids = new Set(parse(spent));
  const purchases = held.purchases.filter((p) => p.salt === null || !ids.has(p.salt.toLowerCase()));
  if (purchases.length === held.purchases.length) return held;
  if (purchases.length === 0) return undefined;
  const releases = purchases.map((p) => p.releasesAtSeconds);
  return {
    credits: Math.min(held.credits, purchases.reduce((sum, p) => sum + p.credits, 0)),
    releasesAtSeconds: releases.some((at) => at === null) ? null : Math.max(...(releases as number[])),
    purchases,
  };
}
