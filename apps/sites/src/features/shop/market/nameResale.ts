// Who browses used NAMEs. They are sold on Ethereum for MANA, so a web3 wallet does, and so does an email account that
// can pay for one there from its own address (ethereum/capability.ts): the NAME's own page sells it to both.
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { MarketplaceAccess } from "@shop/market/access-rule";
import { useEthereumByEmail } from "./ethereum/capability";

export function useNameResaleAccess(): MarketplaceAccess {
  const paysOnEthereum = useEthereumByEmail();
  const { session } = useShopWallet();
  const switchUnread = useRemoteFlagState(REMOTE_FLAG.ethereumByEmail) === null;
  const access = useMarketplaceAccess(paysOnEthereum ? "mana" : "web3", { sendsOnEthereum: paysOnEthereum });
  // An email account waits for the switch: an "off" answered before it would drop the section from its link.
  return access === "off" && switchUnread && session.kind === "web2" ? "pending" : access;
}
