// Whether this page may pay on Ethereum for an email account from its own address, and which wallet signs for it. The
// `dapps-shop-ethereum-by-email` switch must be on, and this browser must hold one of the account's sign-ins:
// - its thirdweb in-app session;
// - or its Magic sign-in (Google, Apple, Discord, X), with `dapps-shop-ethereum-by-magic` on too and no thirdweb session
//   here at all: a browser that holds another account's thirdweb session doesn't say which sign-in is the live one.
// A matching thirdweb session wins. A browser wallet, the in-world Shop and /play never qualify.
// The screens read it once per render (`useEthereumByEmail`). The sender reads it again before every step and after the
// signature (`ethereumByEmailNow`), and the signer keeps to the wallet it started with (`ethereumWalletNow`, `wallets.ts`),
// so a sign-out, an account switch in another tab or a change of sign-in stops a purchase between its steps.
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

/** The capability for `account` now. */
export function ethereumByEmailNow(account: string): boolean {
  return ethereumWalletNow(account) !== null;
}

/** The capability for the signed-in account, per render: the one predicate the screens gate on. */
export function useEthereumByEmail(): boolean {
  const wallet = useShopWallet();
  const on = useRemoteFlag(REMOTE_FLAG.ethereumByEmail);
  const magicOn = useRemoteFlag(REMOTE_FLAG.ethereumByMagic);
  return on && wallet.session.kind === "web2" && walletHere(wallet.session.account, magicOn) !== null;
}
