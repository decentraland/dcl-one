// An account that signed in on this site and that nothing in this browser signs for now (the host's `signerAway`): an email
// account whose in-app signer is gone, or a wallet account with no wallet here. It sees the actions it would have with its
// signer, on what it owns, and each one's dialog says what to do first: sign in again, or connect a wallet. Nothing is asked
// of a signer meanwhile, and after signing in the action waits for another press.

import { REMOTE_FLAG, useRemoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import type { WalletKind } from "@dcl/one-ui/apps/shop/session";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { marketplaceSession } from "@shop/market/access-rule";

import { hasMagicSession } from "@/data/lib/auth/magic-session";

/** How the signed-in account signed in, while its signer isn't here; null when it is, or when nobody recorded how. */
export function useSignerAway(): WalletKind | null {
  const { account, host } = useShopWallet();
  return account ? (host?.signerAway?.() ?? null) : null;
}

/** Whether the signed-in account is a web3 wallet's, also while that wallet isn't here. */
export function useWalletAccount(): boolean {
  const { session, host } = useShopWallet();
  const away = useSignerAway();
  return away === "web3" || marketplaceSession(session, host?.web3Usable !== false).kind === "web3";
}

/**
 * Whether the signed-in email account would send on Ethereum from its own address once it signs in again (`useEthereumByEmail`).
 * A browser that came in through Magic needs Magic's own switch too, as it does with the signer here.
 */
export function useEthereumAfterSignIn(): boolean {
  const away = useSignerAway();
  const on = useRemoteFlag(REMOTE_FLAG.ethereumByEmail);
  const magicOn = useRemoteFlag(REMOTE_FLAG.ethereumByMagic);
  return on && away === "managed" && (magicOn || !hasMagicSession());
}
