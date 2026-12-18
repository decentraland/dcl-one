import { parseRecoverResponse, parseRelayView, type LoadResult, type OutcomeError } from "./auth-request-recovery";
import { authClientHeaders, authCorrelationId } from "@/data/lib/auth/deeplink-identity";

const SAME_ORIGIN_AUTH_API = "/auth-api";
export const AUTH_API_TIMEOUT_MS = 10_000;
const AUTH_API_UNREACHABLE = "Couldn't reach the sign-in server.";

function authApiDeadline(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(AUTH_API_TIMEOUT_MS)
    : undefined;
}

/**
 * The auth API's deadline, and `signal` too when one is given: whichever aborts first. Both hold where
 * `AbortSignal.any` is missing too.
 */
function deadlineOr(signal?: AbortSignal): AbortSignal | undefined {
  const deadline = authApiDeadline();
  if (!signal) return deadline;
  if (!deadline) return signal;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, deadline]);
  const either = new AbortController();
  for (const source of [signal, deadline]) {
    if (source.aborted) {
      either.abort(source.reason);
      break;
    }
    source.addEventListener("abort", () => either.abort(source.reason), { once: true });
  }
  return either.signal;
}

export function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(onTimeout), ms);
    const settle = (value: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    promise.then(settle, () => settle(onTimeout));
  });
}

export async function handoffWithDeadline<T>(
  post: (opts: { signal?: AbortSignal }) => Promise<T>,
): Promise<T> {
  try {
    return await post({ signal: authApiDeadline() });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") throw new Error(AUTH_API_UNREACHABLE);
    throw err;
  }
}

export type OutcomeBody = { sender: string; result?: unknown; error?: OutcomeError };

/** Whether the auth API's refusal says the request already has an answer (posted, or read by the app). */
export function isAlreadyAnswered(error: unknown): boolean {
  return typeof error === "string" && /already been fulfilled|already has a response/.test(error);
}

/**
 * `timeoutMs` is how long each call to the auth API is waited for (AUTH_API_TIMEOUT_MS). `onOutcomeSent` hears each
 * outcome the auth API took, whichever way it was posted: the page's analytics count them there, as upstream's client did.
 */
export function authApiClient(
  authApiUrl: string,
  { timeoutMs = AUTH_API_TIMEOUT_MS, onOutcomeSent }: { timeoutMs?: number; onOutcomeSent?: (body: OutcomeBody) => void } = {},
) {
  const correlationId = authCorrelationId();
  const headers = (values?: HeadersInit): Headers => authClientHeaders(values, correlationId);
  const requestUrl = (id: string, suffix = "") =>
    `${authApiUrl.replace(/\/+$/, "")}/v2/requests/${encodeURIComponent(id)}${suffix}`;

  /** `signal` stops the lookup early (the page left, or its caller ran out of time): it then reads as an error. */
  async function loadRequest(id: string, signal?: AbortSignal): Promise<LoadResult> {
    let res: Response;
    try {
      res = await fetch(requestUrl(id), {
        headers: headers({ accept: "application/json" }),
        cache: "no-store",
        signal: deadlineOr(signal),
      });
    } catch {
      return { kind: "error", message: AUTH_API_UNREACHABLE };
    }
    if (res.ok) {
      const request = parseRecoverResponse(await res.json().catch(() => null));
      return request
        ? { kind: "ok", request }
        : { kind: "error", message: "The sign-in server returned an unexpected response." };
    }
    const body = (await res.json().catch(() => null)) as { error?: string; relay?: unknown } | null;
    const err = body?.error ?? "";
    if (isAlreadyAnswered(err)) {
      // The app read the outcome; a relayed call's state, its hash included, stays on the answer.
      const relay = parseRelayView(body?.relay);
      return relay ? { kind: "fulfilled", relay } : { kind: "fulfilled" };
    }
    if (/has expired/.test(err)) return { kind: "expired" };
    if (/not found/.test(err)) return { kind: "not_found" };
    return { kind: "error", message: err || `The request couldn't be loaded (${res.status}).` };
  }

  async function validationRequirement(id: string): Promise<boolean | null> {
    try {
      const res = await fetch(requestUrl(id, "/validation"), {
        headers: headers(),
        cache: "no-store",
        signal: authApiDeadline(),
      });
      if (!res.ok) {
        discardBody(res);
        return null;
      }
      const body = (await res.json()) as { requiresValidation?: boolean };
      return body?.requiresValidation === true;
    } catch {
      return null;
    }
  }

  async function requiresValidation(id: string): Promise<boolean> {
    return (await validationRequirement(id)) !== false;
  }

  /** Lets go of a response whose body isn't read, so its connection isn't held open. */
  function discardBody(res: Response): void {
    if (res.body && !res.bodyUsed) void res.body.cancel().catch(() => {});
  }

  // The requests whose outcome was counted: a delivery tried again, or a post that landed after its deadline and then
  // reads as already answered, is counted once.
  const counted = new Set<string>();
  function countOutcome(id: string, body: OutcomeBody): void {
    if (counted.has(id)) return;
    counted.add(id);
    try {
      onOutcomeSent?.(body);
    } catch {
      // Counting an outcome never changes how it was delivered.
    }
  }

  async function postOutcome(id: string, body: OutcomeBody, signal?: AbortSignal): Promise<Response> {
    const res = await fetch(requestUrl(id, "/outcome"), {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify(body),
      signal,
    });
    if (res.ok) countOutcome(id, body);
    return res;
  }

  /**
   * Reports an outcome nothing will retry: the page waits for it no longer than the auth API's deadline, but the post
   * itself goes on past it, so a slow report can still land.
   */
  async function reportOutcome(id: string, body: OutcomeBody): Promise<null> {
    return withDeadline(
      postOutcome(id, body).then(
        (res) => {
          discardBody(res);
          return null;
        },
        () => null,
      ),
      timeoutMs,
      null,
    );
  }

  /**
   * Posts an outcome and says whether the request now has one: true when the server took it, or already held an answer
   * for the request; false on any other status, a network failure or the deadline, when it may still be pending.
   * `storedByNode` says the answer the server already holds is this very outcome: the node's relay stores the outcome of
   * a call this page posted to it as the call settles, before the page posts it. That answer is counted too; any other
   * answer the server already held (another device's, say) isn't this page's to count.
   */
  async function deliverOutcome(id: string, body: OutcomeBody, { storedByNode = false } = {}): Promise<boolean> {
    // A delivery is retried (by the reader, or by the submission's owner): once the deadline gives up on this post, it
    // is stopped, so the next attempt doesn't run alongside one nobody waits for anymore.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return withDeadline(
      postOutcome(id, body, controller.signal).then(async (res) => {
        if (res.ok) {
          discardBody(res);
          return true;
        }
        const answer = (await res.json().catch(() => null)) as { error?: unknown } | null;
        const answered = isAlreadyAnswered(answer?.error);
        if (answered && storedByNode) countOutcome(id, body);
        return answered;
      }, () => false),
      timeoutMs,
      false,
    ).finally(() => clearTimeout(timer));
  }

  return { loadRequest, validationRequirement, requiresValidation, postOutcome, reportOutcome, deliverOutcome, discardBody };
}

export const { loadRequest, validationRequirement, requiresValidation, postOutcome, reportOutcome } =
  authApiClient(SAME_ORIGIN_AUTH_API);
