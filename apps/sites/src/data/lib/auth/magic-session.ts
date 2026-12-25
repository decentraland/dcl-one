// from: auth@e081cc6:src/shared/utils/magicSdk.ts (createMagicInstance), src/components/Pages/LoginPage/utils.ts (a new
//       social sign-in logs out of Magic first)
// decentraland/auth is Apache-2.0.
// Magic's client and the session it keeps in its own iframe. Signing out here must end that session too, so a shared
// device is not left signed in to the account through Magic (/auth/callback refuses a return this tab did not start,
// see claimMagicReturn in features/auth/login/magic.ts). A sign-in through Magic leaves a marker as soon as Magic holds a session, so a wallet user's
// sign-out never loads the SDK; the marker goes only once Magic confirms the logout, so a failed or interrupted one is
// retried by the next sign-out.
//
// The SDK versions are upstream's exact pins (decentraland/auth package.json): magic-sdk 27.0.0 and the
// @magic-ext/oauth2 canary that backs the PKCE verifier up to localStorage (auth#304). Move to a stable
// @magic-ext/oauth2 when upstream does.

import { magicApiKey } from "./magic-config";
import { signInKindFor } from "./signin-kind";
import { WalletSignInEndedError } from "./wallet";

type Eip1193 = { request(args: { method: string; params?: unknown[] }): Promise<unknown> };
export type MagicClient = {
  user: {
    isLoggedIn(): Promise<boolean>;
    logout(): Promise<unknown>;
    getIdToken(options: { lifespan: number }): Promise<string>;
  };
  oauth2: {
    loginWithRedirect(config: { provider: string; redirectURI: string; customData?: string; loginHint?: string }): Promise<unknown>;
    getRedirectResult(): Promise<{ oauth?: { userInfo?: { email?: string } } }>;
  };
  rpcProvider: Eip1193;
};

const MARKER = "dcl:auth:magic-session";

export function hasMagicSession(): boolean {
  try {
    return localStorage.getItem(MARKER) !== null;
  } catch {
    return false;
  }
}

/** The browser's Magic marker can outlive a login, so it must accompany this account's managed sign-in. */
export function magicSigningKeyFor(account: string): string {
  return signInKindFor(account) === "managed" && hasMagicSession() ? magicApiKey() : "";
}

type MagicLogin = { rpcProvider: Eip1193; user: { isLoggedIn(): Promise<boolean> } };

/**
 * What Magic says of `account`'s login: `current`; `another` when it plainly answered that another address is logged in;
 * `ended` when it plainly answered that none is (logged out, or no account). Any other answer is `unknown`; a read that
 * fails throws. Every caller signs on the answer, and a signature can move the account's own funds, so only a login
 * answer of exactly `true` can be `current`: any answer but `true` or `false` is `unknown`. Without a `true`, Magic is
 * asked nothing more.
 */
export async function magicAccountState(magic: MagicLogin, account: string): Promise<"current" | "another" | "ended" | "unknown"> {
  const loggedIn: unknown = await magic.user.isLoggedIn();
  if (loggedIn === false) return "ended";
  if (loggedIn !== true) return "unknown";
  const accounts = await magic.rpcProvider.request({ method: "eth_accounts" });
  if (!Array.isArray(accounts)) return "unknown";
  const [first] = accounts as unknown[];
  if (typeof first === "string" && first.toLowerCase() === account.toLowerCase()) return "current";
  if (accounts.length === 0) return "ended";
  return typeof first === "string" && /^0x[0-9a-fA-F]{40}$/.test(first) ? "another" : "unknown";
}

export async function requireMagicAccount(magic: MagicLogin, account: string): Promise<void> {
  if ((await magicAccountState(magic, account)) !== "current") throw new WalletSignInEndedError("Your sign-in has ended. Sign in again on this site.");
}

/** A Magic client; with `network`, one whose provider is on that chain through that RPC (Magic's frame reaches only the RPCs it allows). */
export async function magicClient(apiKey: string, network?: { rpcUrl: string; chainId: number }): Promise<MagicClient> {
  const [{ Magic }, { OAuthExtension }] = await Promise.all([import("magic-sdk"), import("@magic-ext/oauth2")]);
  return new Magic(apiKey, { extensions: [new OAuthExtension()], ...(network ? { network } : {}) }) as unknown as MagicClient;
}

/**
 * Notes that this browser's session came through Magic, with a mark of its own: a signature started under one sign-in is
 * never finished under the next, even the same account's (`typed-data.ts`).
 */
export function markMagicSession(): void {
  try {
    localStorage.setItem(MARKER, globalThis.crypto?.randomUUID?.() ?? `${Date.now()}:${Math.random()}`);
  } catch {
    // Without the marker a sign-out still clears this site's session; only Magic's own may outlive it.
  }
}

/** The mark of this browser's Magic sign-in, or null when there is none. Compared, never shown. */
export function magicSessionMark(): string | null {
  try {
    return localStorage.getItem(MARKER);
  } catch {
    return null;
  }
}

/** Ends Magic's session if this browser signed in through it; resolves once Magic has logged out (or could not). */
export async function endMagicSession(): Promise<void> {
  const key = magicApiKey();
  if (!hasMagicSession() || !key) return;
  try {
    await (await magicClient(key)).user.logout();
  } catch {
    // Magic unreachable: the marker stays, so the next sign-out tries again; this site's session is already gone.
    return;
  }
  try {
    localStorage.removeItem(MARKER);
  } catch {
    // Blocked storage: the next sign-out logs out of Magic again, which is harmless.
  }
}
