// The id a Credits group's authorization is asked for under, kept until its credit comes back. The node answers the same id
// and lines with the credit it already holds, so a purchase tried again after a lost answer holds its Credits once.

import { CREDIT_REQUESTS_KEY_PREFIX } from "../checkout/persistenceKeys";
import type { CartStorage } from "./storage";

/** How long an id is asked under again. The node's credit lasts 5 minutes: the rest is left to sign and send with it. */
export const CREDIT_REQUEST_MS = 3 * 60_000;

/** One account's requests with no credit yet, by group: the lines asked for, their charge, and when they first were asked for (epoch ms). */
type CreditRequests = Record<string, { id: string; lines: string; cents: number; at: number }>;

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

/** Those whose id is still asked under again. */
function recent(storage: CartStorage | null, account: string, now: number): CreditRequests {
  return Object.fromEntries(Object.entries(read(storage, account)).filter(([, r]) => now >= r.at && now - r.at < CREDIT_REQUEST_MS));
}

/** The id to ask for `lines` (charged `cents`) under: the one they were last asked under while it is recent, else `newId`'s, kept from now on. */
export function creditRequestId(storage: CartStorage | null, account: string, keyId: string, lines: string, cents: number, newId: () => string, now: number): string {
  const requests = recent(storage, account, now);
  const kept = requests[keyId];
  if (kept?.lines === lines) return kept.id;
  const id = newId();
  write(storage, account, { ...requests, [keyId]: { id, lines, cents, at: now } });
  return id;
}

/** What the recent requests charge together: the most the node may hold for a purchase that a new try is answered with. */
export function creditsAsked(storage: CartStorage | null, account: string, now: number): number {
  return Object.values(recent(storage, account, now)).reduce((sum, r) => sum + r.cents, 0);
}

/** The group's credit came back: the next one is another purchase's, under an id of its own. */
export function forgetCreditRequest(storage: CartStorage | null, account: string, keyId: string): void {
  const { [keyId]: _answered, ...rest } = read(storage, account);
  write(storage, account, rest);
}
