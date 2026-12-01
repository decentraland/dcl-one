// What this browser handed to Decentraland's relayer for an approval request, kept by the request's id until the app
// has been told what became of it. The request stays pending on the auth server until then, and a reload of a pending
// request would otherwise offer to sign and relay it again while the first call may still land. So the record is
// written before the signed call is posted, and a page that finds one offers only to deliver its outcome.
import type { OutcomeError } from "./auth-request-recovery";

const PREFIX = "dcl:auth:relayed-call:v1:";

/** What the app is to be told: the transaction's hash, or that its outcome is unknown. */
export type SubmissionOutcome = { result: string } | { error: OutcomeError };

export type RelayedSubmission = {
  sender: string;
  /** Null while the call is being submitted: a page that finds it so was left before the relayer answered. */
  outcome: SubmissionOutcome | null;
};

function key(requestId: string): string {
  return `${PREFIX}${requestId}`;
}

function isOutcome(value: unknown): value is SubmissionOutcome {
  if (typeof value !== "object" || value === null) return false;
  const { result, error } = value as { result?: unknown; error?: unknown };
  if (typeof result === "string") return true;
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return typeof code === "number" && typeof message === "string";
}

/**
 * The submission recorded for `requestId`, or null when there is none. A record that can't be read is still one: it was
 * written before a call was posted, so it reads as a submission whose outcome is unknown. Storage that can't be read at
 * all holds none, since nothing is relayed without writing one first.
 */
export function readRelayedSubmission(requestId: string): RelayedSubmission | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key(requestId));
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { sender?: unknown; outcome?: unknown };
    return {
      sender: typeof parsed.sender === "string" ? parsed.sender : "",
      outcome: isOutcome(parsed.outcome) ? parsed.outcome : null,
    };
  } catch {
    return { sender: "", outcome: null };
  }
}

/**
 * Records that `sender`'s signed call for `requestId` is about to be posted: `claimed` once written; `taken` when a
 * submission is already recorded (another tab, or an earlier attempt), and nothing is written; `unavailable` when it
 * can't be written, and the call must not be posted.
 */
export function claimRelayedSubmission(requestId: string, sender: string): "claimed" | "taken" | "unavailable" {
  try {
    if (localStorage.getItem(key(requestId)) !== null) return "taken";
    const record = JSON.stringify({ sender, outcome: null } satisfies RelayedSubmission);
    localStorage.setItem(key(requestId), record);
    return localStorage.getItem(key(requestId)) === record ? "claimed" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** Records what the app is to be told. Best effort: the claimed record already holds back a second approval. */
export function settleRelayedSubmission(requestId: string, sender: string, outcome: SubmissionOutcome): void {
  try {
    localStorage.setItem(key(requestId), JSON.stringify({ sender, outcome } satisfies RelayedSubmission));
  } catch {
    // The claim stays, and reads as an unknown outcome.
  }
}

/** Forgets the submission: the app has been told, or nothing went out. */
export function forgetRelayedSubmission(requestId: string): void {
  try {
    localStorage.removeItem(key(requestId));
  } catch {
    // Nothing to do: storage that can't be written can't be cleared either.
  }
}
