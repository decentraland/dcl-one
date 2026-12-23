// One cancellation per subject in this browser. The lock covers the open wallet prompt, but it
// dies with the tab. Persist uncertainty before asking the wallet so a reload cannot send again.
import { newAttemptId, pageLocks } from "@web-core/web-lock";
import { useMemo, useSyncExternalStore } from "react";

export type CancellationAttempt = { attempt: string; nonce?: string; repeated?: true } & (
  | { status: "unknown"; hash?: never }
  | { status: "pending"; hash: string }
  | { status: "confirmed" | "inactive"; hash?: string }
);
type Snapshot = CancellationAttempt | { status: "unavailable"; attempt?: never } | null;
const prefix = "dcl-shop-cancellation:v1:";
const isHash = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value);
const listeners = new Set<() => void>();

function raw(key: string): string | null | undefined {
  try {
    return localStorage.getItem(prefix + key);
  } catch {
    return undefined;
  }
}

function decode(text: ReturnType<typeof raw>): Snapshot {
  if (text === null) return null;
  if (text) {
    try {
      const { attempt, status, hash, nonce, repeated } = JSON.parse(text);
      if (nonce !== undefined && (typeof nonce !== "string" || !/^(0|[1-9]\d{0,77})$/.test(nonce))) return { status: "unavailable" };
      if (repeated !== undefined && repeated !== true) return { status: "unavailable" };
      const record = { attempt, nonce, repeated };
      if (typeof attempt === "string" && attempt.length > 0) {
        if (status === "unknown" && hash === undefined) return { ...record, status };
        if (status === "pending" && isHash(hash)) return { ...record, status, hash };
        if ((status === "confirmed" || status === "inactive") && (hash === undefined || isHash(hash))) return { ...record, status, hash };
      }
    } catch {
      // An unreadable attempt might have sent a transaction.
    }
  }
  return { status: "unavailable" };
}

export const cancellationAttempt = (key: string) => decode(raw(key));

function save(key: string, value: CancellationAttempt | null): boolean {
  const text = value && JSON.stringify(value);
  try {
    if (text === null) localStorage.removeItem(prefix + key);
    else localStorage.setItem(prefix + key, text);
  } catch {
    return false;
  }
  for (const listener of listeners) listener();
  return raw(key) === text;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const changed = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(prefix)) listener();
  };
  window.addEventListener("storage", changed);
  window.addEventListener("pageshow", listener);
  window.addEventListener("focus", listener);
  return () => {
    window.removeEventListener("storage", changed);
    window.removeEventListener("pageshow", listener);
    window.removeEventListener("focus", listener);
    listeners.delete(listener);
  };
}

export function useCancellationAttempt(key?: string): Snapshot {
  const text = useSyncExternalStore(subscribe, () => key ? raw(key) : null, () => null);
  return useMemo(() => decode(text), [text]);
}

export function endedCancellation(key: string): boolean {
  const status = cancellationAttempt(key)?.status;
  return status === "confirmed" || status === "inactive";
}

export class CancellationBusy extends Error {}
export class CancellationUnavailable extends Error {}

const lockListeners = new Set<(lock: string) => void>();

export function onCancellationUnlock(listener: (lock: string) => void) {
  lockListeners.add(listener);
  return () => lockListeners.delete(listener);
}

async function exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
  const locks = pageLocks();
  if (!locks) throw new CancellationUnavailable();
  let acquired = false;
  try {
    return await locks.request(prefix + key, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new CancellationBusy();
      acquired = true;
      return run();
    });
  } catch (error) {
    if (!acquired && !(error instanceof CancellationBusy)) throw new CancellationUnavailable();
    throw error;
  } finally {
    // Restoring an uncertain attempt notifies subscribers while the lock is still held.
    if (acquired) for (const listener of lockListeners) listener(key);
  }
}

export function matchesCancellation(current: Snapshot, seen: CancellationAttempt): boolean {
  return !!current && current.status !== "unavailable" && current.attempt === seen.attempt &&
    current.status === seen.status && current.hash === seen.hash && current.nonce === seen.nonce && current.repeated === seen.repeated;
}

/** A hint for the retry button. The actual press still needs the lock and the exact record. */
export async function canRetryCancellation(lock: string): Promise<boolean> {
  const locks = pageLocks();
  if (!locks) return false;
  try {
    if (locks.query) return !(await locks.query()).held?.some((entry) => entry.name === prefix + lock);
    return await locks.request(prefix + lock, { ifAvailable: true }, (held) => !!held);
  } catch {
    return false;
  }
}

type Reservation = { submitted: (hash: string) => void; reserveNonce: (nonce: bigint) => void; release: () => void };

/** A hand retry replaces only the attempt the seller saw. Refusing that prompt does not settle the earlier one. */
export function withCancellation(key: string, send: (reservation: Reservation) => Promise<string>, lock = key, retry?: CancellationAttempt): Promise<string> {
  return exclusive(lock, async () => {
    const prior = cancellationAttempt(key);
    if (prior?.status === "unavailable") throw new CancellationUnavailable();
    if (retry) {
      if ((retry.status !== "pending" && retry.status !== "unknown") || !matchesCancellation(prior, retry)) throw new CancellationBusy();
    } else if (prior !== null) throw new CancellationBusy();
    const record = { attempt: newAttemptId(), nonce: retry?.nonce, repeated: retry ? true as const : undefined };
    if (!save(key, { ...record, status: "unknown" })) throw new CancellationUnavailable();
    let held = true;
    const current = () => held && cancellationAttempt(key)?.attempt === record.attempt;
    const update = (status: "pending" | "confirmed", hash: string) => {
      if (current() && isHash(hash)) save(key, { ...record, status, hash });
    };
    try {
      const hash = await send({
        reserveNonce(value) {
          if (!current() || (retry?.nonce !== undefined && value < BigInt(retry.nonce))) throw new CancellationBusy();
          // At the same nonce only one request can run. A higher nonce means the first can no longer run.
          record.nonce = String(value);
          if (!save(key, { ...record, status: "unknown" })) throw new CancellationUnavailable();
        },
        submitted: (value) => update("pending", value),
        release: () => { if (current()) save(key, prior); },
      });
      update("confirmed", hash);
      return hash;
    } finally {
      held = false;
    }
  });
}

/** Apply a later receipt or a definitive chain read only to the exact attempt that triggered it. */
export function settleCancellation(key: string, seen: CancellationAttempt, outcome: "confirmed" | "inactive" | "reverted", lock = key): Promise<boolean> {
  return exclusive(lock, async () => {
    if (!matchesCancellation(cancellationAttempt(key), seen)) return false;
    if (outcome !== "reverted") return save(key, { ...seen, status: outcome });
    if (seen.status !== "pending") return false;
    // The replacement reverting says nothing about the previous transaction.
    return save(key, seen.repeated ? { ...seen, status: "unknown", hash: undefined } : null);
  });
}
