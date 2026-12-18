// Whether this page may pay on Ethereum for an email account from its own address: the `dapps-shop-ethereum-by-email`
// switch is on AND this browser holds a thirdweb in-app session for the signed-in account. A Magic account, a browser
// wallet, the in-world Shop and /play never qualify. The screens read it once per render (`useEthereumByEmail`); the
// in-app wallet's sender reads it again before every step (`ethereumByEmailNow`), so a sign-out or an account switch in
// another tab stops a purchase between its steps.
import { REMOTE_FLAG, remoteFlag, useRemoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";

import { getThirdwebSession } from "@/data/lib/auth/thirdweb/session";

/** This browser's thirdweb session is `account`'s. */
function inAppSessionHere(account: string): boolean {
  const session = getThirdwebSession();
  return session !== null && session.address.toLowerCase() === account.toLowerCase();
}

/** The capability for `account` now, from the switch as this page last read it and the session. */
export function ethereumByEmailNow(account: string): boolean {
  return remoteFlag(REMOTE_FLAG.ethereumByEmail) && inAppSessionHere(account);
}

/** The capability for the signed-in account, per render: the one predicate the screens gate on. */
export function useEthereumByEmail(): boolean {
  const wallet = useShopWallet();
  const on = useRemoteFlag(REMOTE_FLAG.ethereumByEmail);
  return on && wallet.session.kind === "web2" && inAppSessionHere(wallet.session.account);
}
