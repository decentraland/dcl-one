// What Sites pages outside the Shop can offer of the Marketplace, using the same session and rollout rules as Shop.
import { useSyncExternalStore } from "react";

import { hostOr } from "@dcl/one-ui/apps/shop/flags";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { marketplaceAccess, marketplaceSession } from "@shop/market/access-rule";
import { SIGNED_OUT } from "@shop/model/settlement";
import { useShopCapabilities } from "@dcl/one-ui/apps/shop/capabilities";
import { shopSession } from "@dcl/one-ui/apps/shop/session";

import { useAuth } from "../auth/index";
import { currentWalletKind, web3Usable } from "../auth/shop-wallet";
import { readDappsFlags } from "../feature-flags.browser";

const noSubscription = () => () => {};

export function useMarketplaceHere(chromeSigner: string | null): boolean {
  const { identity: authIdentity } = useAuth();
  const identity = authIdentity?.signer.toLowerCase() === chromeSigner?.toLowerCase() ? authIdentity : null;
  // The session is this browser's: unknown on the server and until hydration.
  const hydrated = useSyncExternalStore(noSubscription, () => true, () => false);
  const enabled = hydrated && identity !== null;
  // These pages are not the Shop's, so nothing primed the flags: the service would tell this site's own Referer that
  // every flag is off, so the library reads them from this server, as a client navigation into the Shop does.
  const flag = hostOr("marketplaceFeatures", useRemoteFlagState(REMOTE_FLAG.marketplaceFeatures, enabled, readDappsFlags));
  const caps = useShopCapabilities();
  // Its only Marketplace link is LAND's page, which is for everyone (market/access-rule.ts `everyone`): any signed-in
  // visitor, whatever wallet. The flags are read for a signed-in visitor only, so an anonymous page load asks nothing more.
  return enabled && marketplaceAccess(flag, { session: SIGNED_OUT, resolving: !hydrated }, caps.secondarySales, "everyone") === "on";
}

/**
 * Whether this visitor sees resales, on a page that has one to show (`wanted`): signed out, or signed in with a wallet. An
 * email account sees them when it can pay for one, which only the Shop's pages read: `false` for it here.
 */
export function useResalesHere(wanted: boolean): boolean {
  const { identity } = useAuth();
  const hydrated = useSyncExternalStore(noSubscription, () => true, () => false);
  const enabled = hydrated && wanted;
  const flag = hostOr("marketplaceFeatures", useRemoteFlagState(REMOTE_FLAG.marketplaceFeatures, enabled, readDappsFlags));
  const caps = useShopCapabilities();
  if (!enabled) return false;
  const session = marketplaceSession(shopSession({ identity, walletKind: currentWalletKind(identity) }), !identity || web3Usable(identity));
  return marketplaceAccess(flag, { session, resolving: false, manaHeld: false }, caps.secondarySales, "resales") === "on";
}
