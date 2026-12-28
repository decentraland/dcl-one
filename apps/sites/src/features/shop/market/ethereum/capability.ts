// Whether this page may pay on Ethereum for an email account from its own address, and which wallet signs for it. The
// `dapps-shop-ethereum-by-email` switch must be on, and this browser must hold one of the account's sign-ins:
// - its thirdweb in-app session;
// - or its Magic sign-in (Google, Apple, Discord, X), with `dapps-shop-ethereum-by-magic` on too and no thirdweb session
//   here at all: a browser that holds another account's thirdweb session doesn't say which sign-in is the live one.
// A matching thirdweb session wins. A browser wallet, the in-world Shop and /play never qualify.
// The screens read it once per render (`useEthereumByEmail`). A confirmed purchase or offer is held to the wallet the
// account had when it was pressed (`holdWallet`), and the sender and the offer signer read that it still is, on the same
// sign-in, before every step, right before the wallet signs and once its signature was checked (`walletHeld`). So a
// sign-out, an account switch in another tab or a new sign-in, even the same account's, gets nothing more signed for it.
// What was signed and checked by then can still go on: an offer signed by the held wallet may be posted while its review
// is live. A sign-out ends that review: nothing is posted after it, though a post already handed off goes on.
// The Magic branch is read from what Sites recorded at sign-in: this account's managed sign-in, Magic's marker and the
// key. The marker can outlive a login, so the Magic signer proves the login, the account and the chain before each
// signature (`magic.ts`).
import { REMOTE_FLAG, remoteFlag, useRemoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";

import { magicSessionMark, magicSigningKeyFor } from "@/data/lib/auth/magic-session";
import { getThirdwebSession, thirdwebSessionFingerprint } from "@/data/lib/auth/thirdweb/session";

/**
 * The wallet that signs an account's Ethereum steps here, and the sign-in it stands for: thirdweb's by its session, Magic's
 * by its key and the mark of the sign-in that set it (as `managedSignIn` reads them), so a new sign-in is another.
 */
export type EthereumWallet = { kind: "thirdweb"; session: string } | { kind: "magic"; key: string; mark: string };

/** `account`'s wallet here from its sign-ins, given whether the Magic switch is on. The parent switch is the caller's. */
function walletHere(account: string, magicOn: boolean): EthereumWallet | null {
  const self = account.toLowerCase();
  const thirdweb = getThirdwebSession();
  if (thirdweb) {
    if (thirdweb.address.toLowerCase() !== self) return null;
    return { kind: "thirdweb", session: thirdwebSessionFingerprint(thirdweb) };
  }
  const key = magicOn ? magicSigningKeyFor(self) : "";
  const mark = key ? magicSessionMark() : null;
  return key && mark ? { kind: "magic", key, mark } : null;
}

/** The wallet that signs for `account` now, from the switches as this page last read them and the sign-ins; null when none may. */
export function ethereumWalletNow(account: string): EthereumWallet | null {
  if (!remoteFlag(REMOTE_FLAG.ethereumByEmail)) return null;
  return walletHere(account, remoteFlag(REMOTE_FLAG.ethereumByMagic));
}

/** The same wallet on the same sign-in (as `sameSignIn` tells them): anything started with one ends when it becomes another. */
export function sameEthereumWallet(a: EthereumWallet | null, b: EthereumWallet | null): boolean {
  if (!a || !b) return false;
  if (a.kind === "thirdweb") return b.kind === "thirdweb" && a.session === b.session;
  return b.kind === "magic" && a.key === b.key && a.mark === b.mark;
}

// The wallet each confirmed operation was held to, for as long as the page holds the confirmation.
const held = new WeakMap<object, EthereumWallet>();

/**
 * Holds the confirmed operation to `wallet`: its account's wallet read on the press (`ethereumWalletNow`), whatever is
 * read after. With none, nothing signs for it.
 */
export function holdWallet(confirmed: { readonly account: string }, wallet: EthereumWallet | null): void {
  if (wallet) held.set(confirmed, wallet);
}

/** Whether `account`'s wallet here, with the switches on, is still the one `confirmed` was held to, on the same sign-in. */
export function walletHeld(confirmed: object, account: string): boolean {
  const wallet = held.get(confirmed);
  return wallet !== undefined && sameEthereumWallet(ethereumWalletNow(account), wallet);
}

/** The capability for the signed-in account, per render: the one predicate the screens gate on. */
export function useEthereumByEmail(): boolean {
  const wallet = useShopWallet();
  const on = useRemoteFlag(REMOTE_FLAG.ethereumByEmail);
  const magicOn = useRemoteFlag(REMOTE_FLAG.ethereumByMagic);
  return on && wallet.session.kind === "web2" && walletHere(wallet.session.account, magicOn) !== null;
}
