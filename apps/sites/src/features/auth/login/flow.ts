// from: auth@e081cc6:src/components/Pages/LoginPage/LoginPage.tsx (handleOnConnect: the connect phase, then the
//       signature, and which modal state each failure shows), src/components/ConnectionModal/ConnectionLayout.type.ts
// decentraland/auth is Apache-2.0.
// A browser wallet's sign-in in two phases, so a failure is described by what the reader was actually asked: a wallet
// that never showed a prompt did not "fail to confirm" anything.

import { createIdentityFor } from "@/data/lib/auth/identity";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { browserWalletProvider, connectWallet, detectWallets, getConnectedAddress, selectWallet } from "@/data/lib/auth/wallet";

export type ConnectionState =
  | "connecting"
  | "signing"
  | "validating"
  | "redirecting"
  | "error"
  | "error-generic"
  | "error-locked"
  | "error-signature-unsupported"
  | "error-connection-failed";

export const LOADING_STATES: readonly ConnectionState[] = ["connecting", "signing", "validating", "redirecting"];

type WalletFailure = { code?: unknown; message?: unknown; name?: unknown };

function failure(err: unknown): WalletFailure {
  return typeof err === "object" && err !== null ? (err as WalletFailure) : {};
}

export function isRejection(err: unknown): boolean {
  const f = failure(err);
  if (f.code === 4001 || f.code === "ACTION_REJECTED") return true;
  return typeof f.message === "string" && /user (rejected|denied)|rejected the request/i.test(f.message);
}

export function isExpectedWalletError(err: unknown): boolean {
  return isRejection(err) || failure(err).code === -32002;
}

function isSignatureUnsupported(err: unknown): boolean {
  const code = failure(err).code;
  return code === 4200 || code === -32601;
}

function message(err: unknown): string | null {
  const m = failure(err).message;
  return typeof m === "string" && m ? m : null;
}

export const PENDING_REQUEST_HINT = "A request is already open in your wallet. Open your wallet to finish or dismiss it, then try again.";

export function failureState(err: unknown, askedToSign: boolean): { state: ConnectionState; detail: string | null } {
  if (failure(err).code === -32002) return { state: "error-connection-failed", detail: PENDING_REQUEST_HINT };
  if (askedToSign && isSignatureUnsupported(err)) return { state: "error-signature-unsupported", detail: null };
  if (failure(err).name === "ErrorUnlockingWallet") return { state: "error-locked", detail: null };
  if (!askedToSign) return { state: "error-connection-failed", detail: isExpectedWalletError(err) ? null : message(err) };
  if (isExpectedWalletError(err)) return { state: "error", detail: null };
  return { state: "error-generic", detail: message(err) };
}

export function walletFor(option: "metamask" | "coinbase"): string | null {
  const rdns = option === "metamask" ? "io.metamask" : "com.coinbase.wallet";
  return detectWallets().some((w) => w.rdns === rdns) ? rdns : null;
}

export function hasMetaMask(): boolean {
  if (typeof window === "undefined") return false;
  const injected = window.ethereum as (typeof window.ethereum & { isMetaMask?: boolean }) | undefined;
  return !!injected?.isMetaMask || walletFor("metamask") !== null;
}

export async function signInWithBrowserWallet(
  rdns: string,
  expirationMs: number,
  onPhase: (phase: "connecting" | "signing") => void,
): Promise<AuthIdentity> {
  if (!browserWalletProvider(rdns)) throw new Error("The browser wallet is unavailable.");
  selectWallet(rdns);
  onPhase("connecting");
  const signer = (await getConnectedAddress()) ?? (await connectWallet());
  onPhase("signing");
  const identity = await createIdentityFor(signer, { expirationMs });
  if ((await getConnectedAddress()) !== signer) {
    throw new Error("Your wallet changed accounts. Try again with the account you want to use.");
  }
  return identity;
}
