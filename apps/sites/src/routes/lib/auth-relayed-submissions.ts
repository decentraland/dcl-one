// What this browser handed to Decentraland's relayer for an approval request, kept by the request's id until the request
// expires. The request stays pending on the auth server until the app is told what became of the call, and any page of
// this browser open on it (a reload, another tab) would otherwise offer to sign and relay it again while the first call
// may still land.
//
// Claims are serialized across tabs with a Web Lock named after the request, which the submitting page holds from the
// claim until the relayer's answer is recorded: only one page submits, and a page that finds the lock held waits for
// that answer instead of guessing it. The browser releases the lock when the submitting page goes away, so a record
// still without an outcome once another page holds the lock was left by a page that never heard back: its outcome is
// unknown. While the lock is held, the submitting page may still record a hash (a tab the browser froze, say), so no
// other page settles the outcome for it.
import type { OutcomeError } from "./auth-request-recovery";

const PREFIX = "dcl:auth:relayed-call:v1:";
const LOCK_PREFIX = "dcl-auth-relay:";
/** How long a record lasts when the request's own expiry can't be read. */
const FALLBACK_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** What the app is to be told: the transaction's hash, or that its outcome is unknown. */
export type SubmissionOutcome = { result: string } | { error: OutcomeError };

export type RelayedSubmission = {
  sender: string;
  /** Null while the call is being submitted, or when its page went away before the relayer answered. */
  outcome: SubmissionOutcome | null;
  /** Whether the app has been told the outcome. */
  delivered: boolean;
  /** The request's expiry, in epoch milliseconds: the record is kept until then. */
  expiresAt: number;
};

/** A submission whose outcome is recorded: the relayer's answer, or unknown. */
export type SettledSubmission = RelayedSubmission & { outcome: SubmissionOutcome };

/** A claim on a request's submission: the lock is held until `release`, which is safe to call more than once. */
export type SubmissionClaim = { release: () => void };

function key(requestId: string): string {
  return `${PREFIX}${requestId}`;
}

function lockName(requestId: string): string {
  return `${LOCK_PREFIX}${requestId}`;
}

function lockManager(): LockManager | null {
  const locks = typeof navigator !== "undefined" ? (navigator as { locks?: LockManager }).locks : undefined;
  return locks && typeof locks.request === "function" ? locks : null;
}

function isOutcome(value: unknown): value is SubmissionOutcome {
  if (typeof value !== "object" || value === null) return false;
  const { result, error } = value as { result?: unknown; error?: unknown };
  if (typeof result === "string") return true;
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return typeof code === "number" && typeof message === "string";
}

function parse(raw: string): RelayedSubmission {
  try {
    const parsed = JSON.parse(raw) as { sender?: unknown; outcome?: unknown; delivered?: unknown; expiresAt?: unknown };
    return {
      sender: typeof parsed.sender === "string" ? parsed.sender : "",
      outcome: isOutcome(parsed.outcome) ? parsed.outcome : null,
      delivered: parsed.delivered === true && isOutcome(parsed.outcome),
      // A record without a readable expiry is kept: dropping it could offer the call again.
      expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : Number.POSITIVE_INFINITY,
    };
  } catch {
    return { sender: "", outcome: null, delivered: false, expiresAt: Number.POSITIVE_INFINITY };
  }
}

function write(requestId: string, record: RelayedSubmission): boolean {
  try {
    const value = JSON.stringify(record);
    localStorage.setItem(key(requestId), value);
    return localStorage.getItem(key(requestId)) === value;
  } catch {
    return false;
  }
}

/** Drops the records of requests that have expired: no page can approve those again. */
function pruneExpired(now: number): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const name = localStorage.key(i);
      if (!name?.startsWith(PREFIX)) continue;
      const raw = localStorage.getItem(name);
      if (raw !== null && parse(raw).expiresAt <= now) localStorage.removeItem(name);
    }
  } catch {
    // Pruning is housekeeping only.
  }
}

/**
 * The submission recorded for `requestId`, or null when there is none, or it expired with its request. A record that
 * can't be read is still one: it was written before a call was posted, so it reads as a submission whose outcome is
 * unknown. Storage that can't be read at all holds none, since nothing is relayed without writing one first.
 */
export function readRelayedSubmission(requestId: string, now: number = Date.now()): RelayedSubmission | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key(requestId));
  } catch {
    return null;
  }
  if (raw === null) return null;
  const record = parse(raw);
  if (record.expiresAt <= now) {
    forgetRelayedSubmission(requestId);
    return null;
  }
  return record;
}

/**
 * Claims the submission of `sender`'s relayed call for `requestId`, right before it is posted. `expiresAt` is the
 * request's expiry, in epoch milliseconds (NaN when it can't be read). The claim takes the request's lock without
 * waiting, then, under it, checks the request is still alive and records the submission:
 * - a claim, holding the lock until it is released, once the relayer's answer is recorded;
 * - `taken` when another page holds the lock (it is submitting) or a submission is already recorded: nothing is posted;
 * - `expired` when the request has expired (a wallet that answered after it did): nothing is recorded or posted;
 * - `unavailable` when this browser has no Web Locks or can't store the record: nothing is posted.
 */
export async function claimRelayedSubmission(
  requestId: string,
  sender: string,
  expiresAt: number,
): Promise<SubmissionClaim | "taken" | "expired" | "unavailable"> {
  const locks = lockManager();
  if (!locks) return "unavailable";
  return new Promise((resolve) => {
    locks
      .request(lockName(requestId), { ifAvailable: true }, async (lock) => {
        if (!lock) {
          resolve("taken");
          return;
        }
        const now = Date.now();
        if (expiresAt <= now) {
          resolve("expired");
          return;
        }
        pruneExpired(now);
        if (readRelayedSubmission(requestId, now) !== null) {
          resolve("taken");
          return;
        }
        const recorded = write(requestId, {
          sender,
          outcome: null,
          delivered: false,
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : now + FALLBACK_LIFETIME_MS,
        });
        if (!recorded) {
          resolve("unavailable");
          return;
        }
        let release!: () => void;
        const released = new Promise<void>((done) => (release = done));
        resolve({ release });
        await released;
      })
      .catch(() => resolve("unavailable"));
  });
}

/**
 * Waits up to `waitMs` for a page submitting `requestId`'s call to record the relayer's answer and let go of the lock,
 * then reads the record while holding the lock itself:
 * - the record, once it holds an outcome;
 * - the record, settled with `orphaned`, when it holds none: the page that submitted it went away before the relayer
 *   answered, so the call may or may not have landed;
 * - null when there is no record: the other page sent nothing and let go;
 * - `pending` when the wait ended with the lock still held: the other page is still submitting, or the browser froze it,
 *   and it may yet record a hash. Nothing is settled for it.
 */
export async function awaitRelayedSubmission(
  requestId: string,
  waitMs: number,
  orphaned: SubmissionOutcome,
): Promise<SettledSubmission | null | "pending"> {
  const locks = lockManager();
  // Without Web Locks no page here could have claimed a submission, and none can be known to have let go: a record
  // without an outcome is left as it is.
  if (!locks) {
    const record = readRelayedSubmission(requestId);
    if (!record) return null;
    return record.outcome ? { ...record, outcome: record.outcome } : "pending";
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), waitMs);
  try {
    return await locks.request(lockName(requestId), { signal: controller.signal }, async () => {
      const record = readRelayedSubmission(requestId);
      if (!record) return null;
      if (record.outcome) return { ...record, outcome: record.outcome };
      const settled = { ...record, outcome: orphaned, delivered: false };
      write(requestId, settled);
      return settled;
    });
  } catch {
    // The wait ended before the lock was free (or the lock couldn't be asked for): the submitting page still holds it.
    return "pending";
  } finally {
    clearTimeout(timer);
  }
}

/** Records what the app is to be told. Best effort: the claimed record already holds back a second submission. */
export function settleRelayedSubmission(requestId: string, outcome: SubmissionOutcome): void {
  const record = readRelayedSubmission(requestId);
  if (record) write(requestId, { ...record, outcome, delivered: false });
}

/** Records that the app has been told: the record stays, as the request's marker, until the request expires. */
export function markRelayedSubmissionDelivered(requestId: string): void {
  const record = readRelayedSubmission(requestId);
  if (record?.outcome) write(requestId, { ...record, delivered: true });
}

/** Forgets the submission: nothing of it went out, so a new approval may submit the call. */
export function forgetRelayedSubmission(requestId: string): void {
  try {
    localStorage.removeItem(key(requestId));
  } catch {
    // Nothing to do: storage that can't be written can't be cleared either.
  }
}
