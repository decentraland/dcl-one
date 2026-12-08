import type { Hex } from "viem";
import type { CartStorage } from "../cart/storage";
import { pendingGrantKey, type GrantTarget } from "./persistenceKeys";

export const PENDING_GRANT_HOLD_MS = 60_000;

/**
 * An exact grant sent but not seen to land, kept across tabs and restarts: the signed execution, the allowance it sets and the attempt that made it.
 */
export type PendingGrant = { at: number; attempt: string; amount: string; to: string; data: Hex; nonce: string };

export function createPendingGrantStore<A extends GrantTarget>(
  storageForPage: () => CartStorage | null,
  verify: (grant: PendingGrant, auth: A, account: string) => boolean,
) {
  const digits = (v: unknown): v is string => typeof v === "string" && /^\d+$/.test(v);

  function readPendingGrant(auth: A, account: string): PendingGrant | null {
    try {
      const raw = storageForPage()?.getItem(pendingGrantKey(auth, account)) ?? null;
      const g = raw ? (JSON.parse(raw) as Record<string, unknown> | null) : null;
      if (!g || typeof g.at !== "number" || typeof g.attempt !== "string" || !digits(g.amount)) return null;
      if (typeof g.to !== "string" || typeof g.data !== "string" || !digits(g.nonce)) return null;
      const grant: PendingGrant = { at: g.at, attempt: g.attempt, amount: g.amount, to: g.to, data: g.data as Hex, nonce: g.nonce };
      return verify(grant, auth, account) ? grant : null;
    } catch {
      return null;
    }
  }

  function writePendingGrant(auth: A, account: string, grant: PendingGrant): boolean {
    try {
      const storage = storageForPage();
      if (!storage) return false;
      const key = pendingGrantKey(auth, account);
      const value = JSON.stringify(grant);
      storage.setItem(key, value);
      return storage.getItem(key) === value;
    } catch {
      return false;
    }
  }

  /**
   * Replaces `current` with `next` in one write, only while the record is `current`'s attempt. If the write fails, `current` stays.
   */
  function replacePendingGrant(auth: A, account: string, current: PendingGrant, next: PendingGrant): boolean {
    if (readPendingGrant(auth, account)?.attempt !== current.attempt) return false;
    return writePendingGrant(auth, account, next);
  }

  function clearPendingGrant(auth: A, account: string, grant: PendingGrant | null): void {
    if (!grant) return;
    try {
      if (readPendingGrant(auth, account)?.attempt === grant.attempt) storageForPage()?.removeItem(pendingGrantKey(auth, account));
    } catch {
      // Nothing was stored.
    }
  }
  return { readPendingGrant, writePendingGrant, replacePendingGrant, clearPendingGrant };
}
