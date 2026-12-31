// The credits whose purchase this browser saw go through. The node lists a credit as on hold until its index reads the
// transaction that spent it, which takes a while: meanwhile the Shop doesn't show as held what was already spent. For
// display only: what a purchase may spend is always the node's own balance.

import type { CartStorage } from "../cart/storage";
import { SPENT_CREDITS_KEY_PREFIX } from "../checkout/persistenceKeys";
import type { HeldCredits } from "./credits";

/** How many are kept per account: the node drops each within minutes, and an id never comes back. */
const KEPT = 50;

const listeners = new Set<() => void>();
/** What storage didn't take, by account: known to this page alone. */
const unsaved = new Map<string, string[]>();

const strings = (ids: unknown): string[] => (Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);

function parse(raw: string | null): string[] {
  try {
    return strings(JSON.parse(raw ?? "[]"));
  } catch {
    return [];
  }
}

/** The newest noted for `account` (lowercase), as storage has them now: another tab may have noted more since. */
function kept(storage: CartStorage | null, account: string): string[] {
  let stored: string[] = [];
  try {
    stored = parse(storage?.getItem(SPENT_CREDITS_KEY_PREFIX + account) ?? null);
  } catch {
    // Storage blocked: what this page noted is all there is.
  }
  return [...new Set([...stored, ...(unsaved.get(account) ?? [])])].slice(-KEPT);
}

/**
 * Takes note that `account`'s purchase paid with these credits went through. Never throws, whatever storage or a listener
 * does: the purchase is over by then, and how it ended doesn't depend on this.
 */
export function noteSpentCredits(storage: CartStorage | null, account: string, creditIds: readonly string[]): void {
  const added = strings(creditIds).map((id) => id.toLowerCase());
  if (added.length === 0) return;
  const key = account.toLowerCase();
  const ids = [...new Set([...kept(storage, key).filter((id) => !added.includes(id)), ...added])].slice(-KEPT);
  try {
    if (!storage) throw new Error("no storage");
    storage.setItem(SPENT_CREDITS_KEY_PREFIX + key, JSON.stringify(ids));
    unsaved.delete(key);
  } catch {
    // Storage full or blocked.
    unsaved.set(key, [...new Set([...(unsaved.get(key) ?? []), ...added])].slice(-KEPT));
  }
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // The others still hear of it.
    }
  }
}

/** The credits noted for `account`, as one string that changes only when they do. */
export function spentCredits(storage: CartStorage | null, account: string | null | undefined): string {
  return JSON.stringify(account ? kept(storage, account.toLowerCase()) : []);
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
