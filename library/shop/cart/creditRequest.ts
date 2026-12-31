// The id a Credits group's authorization is asked for under, kept until its credit comes back. The node answers the same id
// and lines with the credit it already holds, so a purchase tried again after a lost answer holds its Credits once.

import { CREDIT_REQUESTS_KEY_PREFIX } from "../checkout/persistenceKeys";
import type { CartGroup } from "./partition";
import type { CartStorage } from "./storage";

/** How long an id is asked under again. The node's credit lasts 5 minutes: the rest is left to sign and send with it. */
export const CREDIT_REQUEST_MS = 3 * 60_000;
/** How long a request may still hold Credits: one asked last under its id at the end of that time, for the 5 minutes its credit lasts. */
export const CREDIT_HELD_MS = CREDIT_REQUEST_MS + 5 * 60_000;

/** One account's requests with no credit yet, by group: the group as the cart held it, the lines asked for, their charge, and when they first were asked for (epoch ms). */
type CreditRequests = Record<string, { id: string; group: string; lines: string; cents: number; at: number }>;

/** What tells a group's lines from another cart's: which they are, how many units, and what they charge. */
const contentOf = (group: CartGroup): string => JSON.stringify([group.lineIds, group.units, group.total.method === "credits" ? group.total.charged : null]);

function read(storage: CartStorage | null, account: string): CreditRequests {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(CREDIT_REQUESTS_KEY_PREFIX + account) ?? "null");
    return parsed && typeof parsed === "object" ? (parsed as CreditRequests) : {};
  } catch {
    return {};
  }
}

function write(storage: CartStorage | null, account: string, requests: CreditRequests): void {
  try {
    if (Object.keys(requests).length > 0) storage?.setItem(CREDIT_REQUESTS_KEY_PREFIX + account, JSON.stringify(requests));
    else storage?.removeItem(CREDIT_REQUESTS_KEY_PREFIX + account);
  } catch {
    // Storage full or blocked: the next try asks under an id of its own.
  }
}

/** Those asked for less than `ms` ago: by default, whose id is still asked under again. */
function recent(storage: CartStorage | null, account: string, now: number, ms = CREDIT_REQUEST_MS): CreditRequests {
  return Object.fromEntries(Object.entries(read(storage, account)).filter(([, r]) => now >= r.at && now - r.at < ms));
}

/** The id to ask for `lines` (charged `cents`) under: the one they were last asked under while it is recent, else `newId`'s, kept from now on. */
export function creditRequestId(storage: CartStorage | null, account: string, group: CartGroup, lines: string, cents: number, newId: () => string, now: number): string {
  const requests = recent(storage, account, now, CREDIT_HELD_MS);
  const kept = recent(storage, account, now)[group.keyId];
  if (kept?.lines === lines) return kept.id;
  const id = newId();
  write(storage, account, { ...requests, [group.keyId]: { id, group: contentOf(group), lines, cents, at: now } });
  return id;
}

/** What the recent requests for these very groups charge together: the most the node may hold for a purchase that a new try is answered with. */
export function creditsAsked(storage: CartStorage | null, account: string, groups: CartGroup[], now: number): number {
  const requests = recent(storage, account, now);
  return groups.reduce((sum, group) => {
    const asked = requests[group.keyId];
    return asked && asked.group === contentOf(group) ? sum + asked.cents : sum;
  }, 0);
}

/** Whether an earlier request that bought any of `lineIds` got no credit this browser knows of, and may still hold some. */
export function creditMayBeHeld(storage: CartStorage | null, account: string, lineIds: readonly string[], now: number): boolean {
  try {
    return Object.values(recent(storage, account, now, CREDIT_HELD_MS)).some(({ group }) => lineIds.some((id) => (JSON.parse(group) as [string[]])[0].includes(id)));
  } catch {
    // A record that can't be read may be one that holds some.
    return true;
  }
}

/** Nothing is held under `id` for a new try to get: the next one is asked for under an id of its own. Another tab's newer id stays. */
export function forgetCreditRequest(storage: CartStorage | null, account: string, keyId: string, id: string): void {
  const { [keyId]: asked, ...rest } = read(storage, account);
  if (asked?.id === id) write(storage, account, rest);
}
