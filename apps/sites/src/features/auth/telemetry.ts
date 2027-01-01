// from: auth@e081cc6:src/hooks/useAnalytics.ts (trackLoginClick, trackLoginSuccess with identifyUser, trackClick,
//       trackTermsOfServiceSuccess, trackAvatarEditSuccess),
//       src/shared/utils/errorHandler.ts (Login Error: `error`, `context`; what it reports and what it leaves out),
//       src/components/EmailLoginModal/useEmailOtp.ts (the OTP events), src/modules/analytics/types.ts (the names),
//       src/shared/auth/httpClient.ts (Request interaction, the outcome events),
//       src/components/Pages/RequestPage/RequestPage.tsx and classifyRequest.ts (the request page's events).
// decentraland/auth is Apache-2.0.
// The sign-in pages' events, with upstream's names and properties, to the auth dapp's own Segment source: the warehouse
// reads the sign-in funnel there. `Login Success` carries the wallet (`eth_address`) and identifies it, as upstream's
// did: the warehouse keys new-wallet attribution, retention and the login type on it. The e-mail never leaves (upstream
// put it on the OTP events). Failures are sent as a category, never as the provider's text, which can carry either. Upstream's `requestId` and `authRequestId` are left
// out too: an approval request's id is a short-lived capability, which the auth source never sends (track.ts AUTH_ROUTES).
import { useEffect, useMemo } from "react";

import { lookupSession, useAnalyticsSid } from "@/core/lib/telemetry/page-view";
import { createTelemetryClient } from "@/core/lib/telemetry/track";

import type { ConnectionOption } from "./login/options";

/** Upstream's `ConnectionType`: a browser or phone wallet is web3, an email or social account web2. */
export type LoginType = "web3" | "web2";

/** Where a sign-in failed: the page's own names for its steps, and upstream's for asking for an email code. */
export type LoginErrorContext =
  | "Social sign-in"
  | "Social sign-in return"
  | "Browser wallet sign-in"
  | "WalletConnect sign-in"
  | "Email code verification"
  | "Email code sign-in"
  | "App handoff"
  | "Error sending verification code"
  | "Error resending OTP";

/**
 * What a failure is reported as: one of a few categories, with `unknown` for the rest. A provider's own text (an OTP
 * refusal, an OAuth error, a wallet's detail) can carry an email or an account address, so it never leaves the page.
 */
export type AuthErrorCategory =
  | "user_rejected"
  | "pending_request"
  | "wallet_locked"
  | "signature_unsupported"
  | "network"
  | "timeout"
  | "rate_limited"
  | "expired"
  | "invalid_code"
  | "not_configured"
  | "unknown";

/** The category of a sign-in failure, read from its code, its name and its text, here in the page. */
export function authErrorCategory(error: unknown): AuthErrorCategory {
  const failure = (error && typeof error === "object" ? error : {}) as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    status?: unknown;
    unreachable?: unknown;
  };
  // -32003 is JSON-RPC's "transaction rejected", which the request page tells the app for a declined request.
  if (failure.code === 4001 || failure.code === -32003 || failure.code === "ACTION_REJECTED") return "user_rejected";
  if (failure.code === -32002) return "pending_request";
  if (failure.code === 4200 || failure.code === -32601) return "signature_unsupported";
  if (failure.name === "ErrorUnlockingWallet") return "wallet_locked";
  if (failure.name === "TimeoutError") return "timeout";
  // thirdweb's own text for too many codes doesn't say so.
  if (failure.name === "ThirdwebError" && failure.status === 429) return "rate_limited";
  if (failure.unreachable === true) return "network";
  const text = (typeof error === "string" ? error : typeof failure.message === "string" ? failure.message : "").toLowerCase();
  if (/user (rejected|denied|cancell?ed)|rejected the request|access_denied/.test(text)) return "user_rejected";
  if (/failed to fetch|load failed|network|offline|internet connection/.test(text)) return "network";
  if (/timed? ?out/.test(text)) return "timeout";
  if (/too many|rate limit/.test(text)) return "rate_limited";
  if (/expired/.test(text)) return "expired";
  if (/(invalid|incorrect|wrong).*(code|otp)|(code|otp).*(invalid|incorrect|wrong)/.test(text)) return "invalid_code";
  if (/not configured/.test(text)) return "not_configured";
  return "unknown";
}

/** The failures a person or their device causes (a refusal, a locked wallet, the network): not ours to fix. */
const EXPECTED_FAILURES: ReadonlySet<AuthErrorCategory> = new Set([
  "user_rejected",
  "pending_request",
  "wallet_locked",
  "signature_unsupported",
  "network",
  "timeout",
  "rate_limited",
  "expired",
  "invalid_code",
]);

/**
 * A failure's name as reported: a class name in letters alone (`TypeError`, `ErrorUnlockingWallet`), or nothing. Digits
 * are refused, so a wallet address or a request id a provider puts there never passes.
 */
function errorName(value: unknown): string {
  return typeof value === "string" && /^[A-Z][A-Za-z]{0,59}$/.test(value) ? value : "";
}

/** A failure's code as reported: a bounded integer (`-32603`) or a symbolic constant (`ACTION_REJECTED`), or nothing. */
function errorCode(value: unknown): string {
  if (typeof value === "number") return Number.isInteger(value) && Math.abs(value) < 1_000_000 ? String(value) : "";
  return typeof value === "string" && /^[A-Z][A-Z_]{0,59}$/.test(value) ? value : "";
}

/**
 * Reports a sign-in failure nobody expects, as upstream's handler reports to Sentry what isn't a wallet's or the
 * network's: through the console, which Sites sends to its client-error endpoint (routes/root.tsx). Only where it failed,
 * its category, its name and its code go; the failure's text stays in the page, as in the events.
 */
export function reportUnexpectedFailure(error: unknown, context: string): void {
  try {
    const category = authErrorCategory(error);
    if (EXPECTED_FAILURES.has(category)) return;
    const failure = (error && typeof error === "object" ? error : {}) as { code?: unknown; name?: unknown };
    const name = errorName(failure.name) || (error instanceof Error ? "Error" : typeof error);
    const code = errorCode(failure.code);
    console.error(`[auth] unexpected failure in ${context} (${category}): ${name}${code ? ` (code ${code})` : ""}`);
  } catch {
    // Reporting must never throw back into the caller's catch block.
  }
}

export type AuthTracker = {
  /** `Click Login Button`: a sign-in method picked. */
  loginClick(method: ConnectionOption, type: LoginType): void;
  /** `Login Success`: a session made, with its wallet (`eth_address`), which is then identified. */
  loginSuccess(account: string, type: LoginType, method?: ConnectionOption): void;
  /** `Login Error`: a sign-in that failed, as its category (authErrorCategory), and where. */
  loginError(error: unknown, context: LoginErrorContext): void;
  /** `OTP Verification Success`: the code was accepted, whatever happens to the sign-in after it. */
  otpVerified(): void;
  /**
   * The code was refused: `OTP Verification Failure` and, as upstream's handler also counted it, `Login Error`
   * (context `Email code verification`), both as the failure's category.
   */
  otpFailed(error: unknown): void;
  otpResent(): void;
  /** `Deep link auth success`: the app's sign-in request got the session (the identity was posted for it). */
  handoffSucceeded(): void;
  /** `Terms of service success`: a new account's terms accepted and its profile saved. */
  termsAccepted(): void;
  /** `Avatar Edit Success`: a new account's profile saved with this look. */
  avatarSaved(avatar: { bodyShape: string; wearables: string[] }): void;
};

const NOTHING: AuthTracker = {
  loginClick() {},
  loginSuccess() {},
  loginError() {},
  otpVerified() {},
  otpFailed() {},
  otpResent() {},
  handoffSucceeded() {},
  termsAccepted() {},
  avatarSaved() {},
};

/** A wallet address, the only account `Login Success` names. */
const WALLET = /^0x[0-9a-fA-F]{40}$/;

/** The tracker for a visitor's session id (`sid`, also Sites' anonymous id), or one that sends nothing without one. */
export function authTracker(sid: string): AuthTracker {
  if (!sid) return NOTHING;
  const client = createTelemetryClient({ source: "auth", anonymousId: sid });
  return {
    loginClick: (method, type) => client.track("Click Login Button", { method, type }),
    loginSuccess: (account, type, method) => {
      const wallet = WALLET.test(account) ? account.toLowerCase() : "";
      client.track("Login Success", { ...(wallet ? { eth_address: wallet } : {}), type, ...(method ? { method } : {}) });
      // Upstream's identifyUser: the visitor's anonymous id is the wallet's from here on.
      if (wallet) client.identify(wallet, { ethAddress: wallet });
    },
    loginError: (error, context) => client.track("Login Error", { error: authErrorCategory(error), context }),
    otpVerified: () => client.track("OTP Verification Success", {}),
    otpFailed: (error) => {
      client.track("OTP Verification Failure", { error: authErrorCategory(error) });
      client.track("Login Error", { error: authErrorCategory(error), context: "Email code verification" });
    },
    otpResent: () => client.track("OTP Resend", {}),
    handoffSucceeded: () => client.track("Deep link auth success", { type: "success" }),
    termsAccepted: () => client.track("Terms of service success", { is_guest: false }),
    avatarSaved: ({ bodyShape, wearables }) =>
      client.track("Avatar Edit Success", { is_guest: false, avatar_shape: { bodyShape, wearables } }),
  };
}

/** The facts of `Request classified`: kinds, contract and function names and reasons, never a payload. */
export type RequestSummary = Record<string, string | boolean | null>;

/** Why a deep-link sign-in didn't reach the app, in upstream's words. */
export type DeepLinkFailure = "invalid_request_id" | "post_identity_failed";

/** An outcome posted to the auth API for a request: the result the app gets, or the error it is told. */
export type SentOutcome = { result?: unknown; error?: unknown };

export type RequestTracker = {
  /** `Request interaction`: a request loaded and passed the page's checks, with its method. */
  interaction(method: string): void;
  /** `Request classified`: what the page decided the request is (auth-request-telemetry.ts). */
  classified(summary: RequestSummary): void;
  /** `Click Button` with `Approve Wallet Interaction`: the wallet gave what the request asked for. */
  approved(method: string): void;
  /** `Click Button` with `Deny Wallet Interaction`: the reader declined it. */
  denied(): void;
  /** `Request outcome sent successfully` or `Request outcome sent with error`: the auth API took the outcome. */
  outcomeSent(outcome: SentOutcome): void;
  /** `Expired request`: a request on screen ran out of time. Times are epoch milliseconds. */
  expired(times: { requestTime: number; timeTheSiteStartedLoading: number }): void;
  /** `Deep link auth failed`. */
  deepLinkFailed(reason: DeepLinkFailure): void;
  /** `Click Button` with `Identity Deep Link Opened`: the app is opened with the session handed to it. */
  deepLinkOpened(): void;
  /** `Deep link auth success`: the session was posted for the app's deep link. */
  deepLinkSucceeded(): void;
  /** `Error loading request`: the request couldn't be read or checked, as its category, with its method when known. */
  loadFailed(error: unknown, requestType?: string): void;
  /** `Login Error` with context `Wallet interaction`: the wallet failed the approved request, as upstream counted it. */
  interactionFailed(error: unknown): void;
  /** `Transaction review restarted`: the request is looked up and reviewed again, with upstream's reason. */
  reviewRestarted(reason: ReviewRestartReason): void;
};

/** Why a review starts over, in upstream's words; this page restarts one only when a lookup couldn't answer. */
export type ReviewRestartReason = "lookup_unavailable";

const NO_REQUEST_EVENTS: RequestTracker = {
  interaction() {},
  classified() {},
  approved() {},
  denied() {},
  outcomeSent() {},
  expired() {},
  deepLinkFailed() {},
  deepLinkOpened() {},
  deepLinkSucceeded() {},
  loadFailed() {},
  interactionFailed() {},
  reviewRestarted() {},
};

/** The request page's tracker for a visitor's session id, or one that sends nothing without one. */
export function requestTracker(sid: string): RequestTracker {
  if (!sid) return NO_REQUEST_EVENTS;
  // No userId, request id or wallet: see the note at the top.
  const client = createTelemetryClient({ source: "auth", anonymousId: sid });
  return {
    interaction: (method) => client.track("Request interaction", { type: "Wallet interaction", requestType: method }),
    classified: (summary) => client.track("Request classified", summary),
    approved: (method) => client.track("Click Button", { action: "Approve Wallet Interaction", method }),
    denied: () => client.track("Click Button", { action: "Deny Wallet Interaction" }),
    outcomeSent: (outcome) =>
      outcome.error === undefined
        ? client.track("Request outcome sent successfully", { type: "success", method: "outcome_send" })
        : client.track("Request outcome sent with error", {
            type: "failed",
            method: "outcome_send",
            error: authErrorCategory(outcome.error),
          }),
    expired: ({ requestTime, timeTheSiteStartedLoading }) =>
      client.track("Expired request", { browserTime: Date.now(), requestTime, timeTheSiteStartedLoading }),
    deepLinkFailed: (reason) => client.track("Deep link auth failed", { reason }),
    deepLinkOpened: () => client.track("Click Button", { action: "Identity Deep Link Opened" }),
    deepLinkSucceeded: () => client.track("Deep link auth success", { type: "success" }),
    loadFailed: (error, requestType) =>
      client.track("Error loading request", {
        error: authErrorCategory(error),
        context: "Error recovering request",
        browserTime: Date.now(),
        requestType: requestType ?? "Unknown",
      }),
    interactionFailed: (error) => client.track("Login Error", { error: authErrorCategory(error), context: "Wallet interaction" }),
    reviewRestarted: (reason) => client.track("Transaction review restarted", { reason }),
  };
}

type Methods<T> = { [K in keyof T]: (...args: never[]) => void };

/**
 * The root loader's session id, or "" where the page renders outside the site's router (no root data to read). The
 * hook's own calls are the same either way, so the order of hooks holds.
 */
function useRootSid(): string {
  try {
    return useAnalyticsSid();
  } catch {
    return "";
  }
}

/**
 * A tracker for the visitor's session: the root loader's when the page has it (`sid`), sent at once, so a sign-in that
 * navigates away right after its success still counts it. Without one (the sign-in pages also render outside the
 * site's router) it sends once `/internal/session` answers (one lookup per document, shared): calls keep their order,
 * none is lost while the lookup runs, and with no session they send nothing.
 */
function sessionTracker<T extends Methods<T>>(make: (sid: string) => T, nothing: T, sid = ""): T & { start(): void } {
  if (sid) return { ...make(sid), start: () => {} };
  let ready: Promise<T> | null = null;
  const start = () => (ready ??= lookupSession().then((session) => (session ? make(session.sid) : nothing)));
  type Call = (...args: unknown[]) => void;
  const deferred: Record<string, Call> = {};
  for (const name of Object.keys(nothing)) {
    deferred[name] = (...args) => {
      void start().then((tracker) => (tracker as unknown as Record<string, Call>)[name](...args));
    };
  }
  return { ...(deferred as unknown as T), start: () => void start() };
}

/** The sign-in pages' tracker; a failure nobody expects is also reported, at once (reportUnexpectedFailure). */
function signInTracker(sid: string): AuthTracker & { start(): void } {
  const tracker = sessionTracker(authTracker, NOTHING, sid);
  return {
    ...tracker,
    loginError: (error, context) => {
      reportUnexpectedFailure(error, context);
      tracker.loginError(error, context);
    },
    otpFailed: (error) => {
      reportUnexpectedFailure(error, "Email code");
      tracker.otpFailed(error);
    },
  };
}

/**
 * The page's tracker: the same anonymous id Sites uses (the session id) and the verified wallet, if any. The lookup
 * starts on mount, so a sign-in that ends in a redirect finds it done and its success leaves before the page does.
 */
export function useAuthTracker(): AuthTracker {
  const sid = useRootSid();
  const tracker = useMemo(() => signInTracker(sid), [sid]);
  useEffect(() => tracker.start(), [tracker]);
  return tracker;
}

/** The request page's tracker; a load or wallet failure nobody expects is also reported (reportUnexpectedFailure). */
function approvalTracker(sid: string): RequestTracker & { start(): void } {
  const tracker = sessionTracker(requestTracker, NO_REQUEST_EVENTS, sid);
  return {
    ...tracker,
    loadFailed: (error, requestType) => {
      reportUnexpectedFailure(error, "Request loading");
      tracker.loadFailed(error, requestType);
    },
    interactionFailed: (error) => {
      reportUnexpectedFailure(error, "Wallet interaction");
      tracker.interactionFailed(error);
    },
  };
}

/** The request page's tracker, as useAuthTracker. */
export function useRequestTracker(): RequestTracker {
  const sid = useRootSid();
  const tracker = useMemo(() => approvalTracker(sid), [sid]);
  useEffect(() => tracker.start(), [tracker]);
  return tracker;
}
