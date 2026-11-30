import { isIdentityExpired } from "@/data/lib/auth/expiry";
import type { SignInKind } from "@/data/lib/auth/signin-kind";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { loginPath } from "@/features/auth/login/redirect";

const FLOW_PARAM = "flow";
const DEEP_LINK_FLOW_VALUE = "deeplink";
const BRIDGE_ONLY_PARAM = "bridgeOnly";
const AUTH_REQUEST_ID_PARAM = "authRequestId";
const TARGET_CONFIG_PARAM = "targetConfigId";
const EXPLORER_DEEP_LINK = "decentraland://";

/**
 * The desktop app a deep-link sign-in hands back to, picked by `targetConfigId`.
 * `holdsVerifier`: the app derives its request id from a verifier it presents
 * when it fetches the identity.
 */
export type DeepLinkTarget = { appName: string; deepLink: string; holdsVerifier: boolean };

const EXPLORER_TARGET: DeepLinkTarget = {
  appName: "Decentraland",
  deepLink: EXPLORER_DEEP_LINK,
  holdsVerifier: false,
};

const DEEP_LINK_TARGETS: Record<string, DeepLinkTarget> = {
  "creator-hub": { appName: "Creator Hub", deepLink: "dcl-creator-hub://", holdsVerifier: true },
};

export function getDeepLinkTarget(params: URLSearchParams): DeepLinkTarget {
  const id = (params.get(TARGET_CONFIG_PARAM) ?? "").toLowerCase();
  return Object.hasOwn(DEEP_LINK_TARGETS, id) ? DEEP_LINK_TARGETS[id] : EXPLORER_TARGET;
}

/**
 * The request id a deep-link identity is bound to: only for an app that holds
 * the verifier, since the server then refuses any pickup without it.
 */
export function identityBindingFor(loaded: {
  id: string;
  deepLinkIdValid: boolean;
  target: DeepLinkTarget;
}): string | undefined {
  return loaded.deepLinkIdValid && loaded.target.holdsVerifier ? loaded.id : undefined;
}

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuidV4(value: string): boolean {
  return UUID_V4_RE.test(value);
}

export function isDeepLinkFlowEnabled(params: URLSearchParams): boolean {
  return (params.get(FLOW_PARAM) ?? "").toLowerCase() === DEEP_LINK_FLOW_VALUE;
}

export function isBridgeOnlyEnabled(params: URLSearchParams): boolean {
  if (!params.has(BRIDGE_ONLY_PARAM)) return false;
  const value = (params.get(BRIDGE_ONLY_PARAM) ?? "").toLowerCase();
  return value === "" || value === "true";
}

export function getAuthRequestId(params: URLSearchParams): string | null {
  return params.get(AUTH_REQUEST_ID_PARAM);
}

export function startsRequestRecovery(loaded: { isDeepLink: boolean; valid: boolean }): boolean {
  return !loaded.isDeepLink && loaded.valid;
}

const ENVIRONMENT = "production";

function getDeeplinkQueryParams(
  bridgeOnly?: boolean,
  authRequestId?: string | null,
): URLSearchParams {
  const env = ENVIRONMENT.toLowerCase();
  const params = new URLSearchParams();
  if (env !== "production") {
    params.set("dclenv", env === "development" ? "zone" : env);
  }
  if (bridgeOnly) params.set("bridgeOnly", "true");
  if (authRequestId) params.set("authRequestId", authRequestId);
  return params;
}

export function getExplorerDeeplink(
  deepLink?: string,
  bridgeOnly?: boolean,
  authRequestId?: string | null,
): string {
  const base = deepLink || EXPLORER_DEEP_LINK;
  const query = getDeeplinkQueryParams(bridgeOnly, authRequestId).toString();
  return query ? `${base}?${query}` : base;
}

export function getSigninDeeplink(
  deepLink: string | undefined,
  identityId: string,
  bridgeOnly?: boolean,
  authRequestId?: string | null,
): string {
  const params = new URLSearchParams({ signin: identityId });
  getDeeplinkQueryParams(bridgeOnly, authRequestId).forEach((value, key) =>
    params.set(key, value),
  );
  return `${deepLink || EXPLORER_DEEP_LINK}open?${params.toString()}`;
}

export function authApiUrlFor(host: string): string {
  const bare = host.toLowerCase();
  if (!bare || bare.includes(":") || bare === "localhost" || bare.endsWith(".localhost")) {
    return "/auth-api";
  }
  return `https://auth-api.${bare}`;
}

export function resolveAuthApiUrl(configured: string | undefined, host: string): string {
  const explicit = (configured ?? "").trim().replace(/\/+$/, "");
  return explicit || authApiUrlFor(host);
}

function isMobileUserAgent(userAgent: string): boolean {
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(userAgent);
}

const DEEPLINK_DETECTION_TIMEOUT = 5000;

export function launchDeepLink(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (isMobileUserAgent(navigator.userAgent)) {
      window.location.href = url;
      resolve(true);
      return;
    }

    const iframe = document.createElement("iframe");
    iframe.setAttribute("style", "display: none");
    iframe.src = url;

    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      window.removeEventListener("blur", handleAppLaunch);
      window.removeEventListener("pagehide", handleAppLaunch);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      iframe.remove();
    };

    const settle = (wasLaunched: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(wasLaunched);
    };

    const handleAppLaunch = () => settle(true);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") settle(true);
    };

    window.addEventListener("blur", handleAppLaunch);
    window.addEventListener("pagehide", handleAppLaunch);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    timeoutId = setTimeout(() => settle(false), DEEPLINK_DETECTION_TIMEOUT);
    document.body.appendChild(iframe);
  });
}

// The `loginMethod` an app asks for, by the kind of account it signs in. Anything else asks for nothing in particular.
const WALLET_LOGIN_METHODS = new Set(["metamask", "coinbase", "rabby", "wallet-connect", "fortmatic"]);
const MANAGED_LOGIN_METHODS = new Set(["email", "google", "apple", "discord", "x"]);

/**
 * An app's `loginMethod` as the sign-in page names its options. The Unity Explorer sends upper case (`METAMASK`), and
 * the mobile app `walletconnect` / `wallet_connect` and `twitter`.
 */
export function normalizeLoginMethod(value: string): string {
  const method = value.trim().toLowerCase().replace(/_/g, "-");
  if (method === "walletconnect") return "wallet-connect";
  if (method === "twitter") return "x";
  return method;
}

/**
 * Whether this browser's session was signed in some other way than the app asked for: a managed account (email or a
 * social provider) when it asked for a wallet, or a wallet when it asked for email or a social provider. As upstream's
 * page does, such a session is not handed over. An unrecorded kind, or no method, is never a mismatch.
 */
export function isSessionMismatch(kind: SignInKind | null, loginMethod: string): boolean {
  const method = normalizeLoginMethod(loginMethod);
  if (kind === "managed") return WALLET_LOGIN_METHODS.has(method);
  if (kind === "web3") return MANAGED_LOGIN_METHODS.has(method);
  return false;
}

/**
 * The least a handed-over session must have left. The Explorer does not reuse a stored sign-in with a day or less left
 * at its next start, so a session closer to its end would have the player sign in again almost at once.
 */
export const MIN_HANDOFF_LIFETIME_MS = 24 * 60 * 60 * 1000;

// Marks a request URL the visitor comes back to after being signed out by this page: whatever they sign in with next
// is theirs to hand over, even if it is still not the app's method (one the browser cannot offer, say), so the page
// never signs them out twice.
const REAUTH_PARAM = "reauth";

export type DeepLinkSessionStep =
  | { kind: "continue"; identity: AuthIdentity }
  | { kind: "sign_in"; signOutFirst: boolean };

/**
 * What a deep-link sign-in does with this browser's session. A live one that fits the app's `loginMethod` is handed
 * over as it is, like upstream's page posts the identity its login made. Without one the visitor signs in first, with
 * any method. One that ends within a day, or (unless the visitor just signed in again here) was signed in another way
 * than the app asked for, is signed out first, or the sign-in page would send it straight back.
 */
export function deepLinkSessionStep(
  identity: AuthIdentity | null,
  kind: SignInKind | null,
  loginMethod: string,
  { reauthenticated = false, now = Date.now() }: { reauthenticated?: boolean; now?: number } = {},
): DeepLinkSessionStep {
  if (!identity || isIdentityExpired(identity, now)) return { kind: "sign_in", signOutFirst: false };
  if (isIdentityExpired(identity, now + MIN_HANDOFF_LIFETIME_MS)) return { kind: "sign_in", signOutFirst: true };
  if (!reauthenticated && isSessionMismatch(kind, loginMethod)) return { kind: "sign_in", signOutFirst: true };
  return { kind: "continue", identity };
}

/** Whether the visitor is back from a sign-in this page sent them to after signing them out. */
export function isReauthenticated(params: URLSearchParams): boolean {
  return params.has(REAUTH_PARAM);
}

/** `returnTo` (a path on this site) marked as the page to come back to after being signed out here. */
export function withReauthMarker(returnTo: string): string {
  const url = new URL(returnTo, "https://site.invalid");
  url.searchParams.set(REAUTH_PARAM, "1");
  return url.pathname + url.search + url.hash;
}

/** The sign-in page for a deep-link visitor: it comes back to `returnTo` and starts the app's chosen method. */
export function deepLinkLoginPath(returnTo: string, loginMethod: string): string {
  const path = loginPath(returnTo);
  const method = normalizeLoginMethod(loginMethod);
  return method ? `${path}&loginMethod=${encodeURIComponent(method)}` : path;
}

type IdentityHandoffOutcome = { kind: "ok"; identityId: string } | { kind: "post_error"; message: string };

function messageOf(err: unknown, fallback: string): string {
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : fallback;
}

/** Posts the session's identity for the app to pick up; a failure keeps nothing, so Try again posts it once more. */
export async function handOffIdentity(
  identity: AuthIdentity,
  postIdentity: (identity: AuthIdentity) => Promise<{ identityId: string }>,
): Promise<IdentityHandoffOutcome> {
  try {
    const { identityId } = await postIdentity(identity);
    return { kind: "ok", identityId };
  } catch (err) {
    return { kind: "post_error", message: messageOf(err, "Unknown error") };
  }
}
