// from: auth@e081cc6:src/hooks/useEnsureProfile.ts, src/hooks/useSkipSetup.ts
// decentraland/auth is Apache-2.0.
// What a sign-in does before going on: an account without a named profile goes to the profile setup first, unless the
// app that asked for the sign-in makes the profile itself.

import { profileState } from "@/data/lib/catalyst/social/profile";

import { isMobileDevice } from "../login/options";
import { safeRedirectTarget } from "../login/redirect";

/** The sign-in targets upstream knows. */
const TARGET_CONFIGS = new Set(["default", "alternative", "ios", "android", "creator-hub"]);
/** The sign-in targets whose app makes the profile itself. */
const SKIP_SETUP_TARGETS = new Set(["alternative", "ios", "android", "creator-hub"]);

const QUICK_SETUP_PATH = "/auth/quick-setup";

/** Shown when the profile can't be read: the sign-in stops rather than set up a profile the account may have. */
export const PROFILE_UNKNOWN_TITLE = "We couldn't load your profile";
export const PROFILE_UNKNOWN_MESSAGE = "We couldn't check your profile right now. Please try again in a moment.";

/** The profile setup that comes back to `redirectTo` (a path on this site), carrying the invite's referrer. */
export function quickSetupPath(redirectTo: string, referrer: string | null): string {
  const params = new URLSearchParams({ redirectTo });
  if (referrer) params.set("referrer", referrer);
  return `${QUICK_SETUP_PATH}?${params}`;
}

/** The sign-in's target, as upstream's `getTargetConfigId`: the page's own when it names one, else its `redirectTo`'s. */
function targetConfigOf(search: URLSearchParams, redirectTo: string | null, here: URL): string | null {
  const own = search.get("targetConfigId");
  if (own && TARGET_CONFIGS.has(own)) return own;
  if (!redirectTo) return null;
  try {
    const fromRedirect = new URL(redirectTo, here.origin).searchParams.get("targetConfigId");
    return fromRedirect && TARGET_CONFIGS.has(fromRedirect) ? fromRedirect : null;
  } catch {
    return null;
  }
}

/**
 * Whether the sign-in leaves for somewhere outside the sign-in pages: a return to a request page or to the sign-in
 * itself is part of an app's sign-in.
 */
export function hasExplicitRedirect(redirectTo: string | null, hasState: boolean, here: URL): boolean {
  if (redirectTo) {
    try {
      const url = new URL(redirectTo, here.origin);
      const internal =
        url.hostname === here.hostname && (url.pathname.startsWith("/auth/requests/") || url.pathname.startsWith("/auth/login"));
      if (internal) return false;
    } catch {
      // A malformed target is not an internal one.
    }
  }
  return !!redirectTo || hasState;
}

export type SkipSetupInput = {
  /** The sign-in page's own query. */
  search: URLSearchParams;
  /** Where the sign-in goes on to, as the page received it (its query's `redirectTo`, or the social provider's). */
  redirectTo: string | null;
  /** The page came back from the social provider (`state` in its query). */
  hasState?: boolean;
  here: URL;
  userAgent: string;
  maxTouchPoints?: number;
  /** The `dapps-onboarding-to-explorer` rollout. */
  onboardingToExplorer: boolean;
};

/**
 * Whether this sign-in skips the profile setup: on a phone, whose app makes the profile; for an app's sign-in target
 * that does; and, under the rollout, for an Explorer sign-in that leaves for no site page.
 */
export function skipSetup(input: SkipSetupInput): boolean {
  if (isMobileDevice(input.userAgent, input.maxTouchPoints)) return true;
  if (SKIP_SETUP_TARGETS.has(targetConfigOf(input.search, input.redirectTo, input.here) ?? "")) return true;
  return input.onboardingToExplorer && !hasExplicitRedirect(input.redirectTo, input.hasState ?? false, input.here);
}

export type ProfileGate = { kind: "ready" } | { kind: "setup"; href: string } | { kind: "unknown" };

/** Whether `target` (a path on this site) is the profile setup, which carries its own target and referrer. */
function isQuickSetup(target: string): boolean {
  return target === QUICK_SETUP_PATH || target.startsWith(`${QUICK_SETUP_PATH}?`);
}

/**
 * Where a signed-in account goes next: on, with a named profile; to the setup without one; and nowhere while the
 * profile can't be read, so an existing profile is never replaced by a default one. A target that is the setup itself
 * is where the account goes either way, never a setup inside another.
 */
export async function ensureProfile(
  account: string,
  opts: { redirectTo: string; referrer: string | null; daoPeer: string | null; signal?: AbortSignal },
): Promise<ProfileGate> {
  const state = await profileState(account, { signal: opts.signal, daoPeer: opts.daoPeer });
  if (state === "unknown") return { kind: "unknown" };
  if (state === "complete") return { kind: "ready" };
  const href = isQuickSetup(opts.redirectTo) ? opts.redirectTo : quickSetupPath(opts.redirectTo, opts.referrer);
  return { kind: "setup", href };
}

export type AfterSignIn = {
  /** Where the sign-in goes on to, as the page received it; checked before any use. */
  redirectTo: string | null;
  /** The page came back from the social provider. */
  hasState?: boolean;
  /** The invite's referrer, carried to the setup that registers it. */
  referrer: string | null;
  onboardingToExplorer: boolean;
  /** The Decentraland peer of this node's network (`daoPeerUrl`), which holds profiles this node may not. */
  daoPeer: string | null;
  signal?: AbortSignal;
};

/**
 * The profile check every sign-in page makes in the browser once an account is signed in: `ready` when this sign-in
 * skips the setup or the account has a named profile. An aborted check answers `unknown`; its caller drops it.
 */
export function nextAfterSignIn(account: string, opts: AfterSignIn): Promise<ProfileGate> {
  const here = new URL(window.location.href);
  const skip = skipSetup({
    search: here.searchParams,
    redirectTo: opts.redirectTo,
    hasState: opts.hasState,
    here,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    onboardingToExplorer: opts.onboardingToExplorer,
  });
  if (skip) return Promise.resolve({ kind: "ready" });
  return ensureProfile(account, {
    redirectTo: safeRedirectTarget(opts.redirectTo, here),
    referrer: opts.referrer,
    daoPeer: opts.daoPeer,
    signal: opts.signal,
  });
}
