import { useState, type ReactNode } from "react";
import { Navigate } from "react-router";
import { shopPath } from "@shop/route-pages";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { MarketplaceAudience } from "@shop/market/access-rule";

import { useEmailTrading } from "./emailTrading";
import { useEthereumByEmail } from "./ethereum/capability";

/**
 * A Marketplace page for `audience` (market/access-rule.ts): nothing while pending, the Shop's overview when it is off
 * for this visitor. `emailTrading`: an email account may also open it while the web Shop lets it trade its own resales
 * (`useEmailTrading`; the page checks its token), `ethereumByEmail` while it can send on Ethereum from its own address
 * (`useEthereumByEmail`), and `ethereumTrading` while the email trading switch is on too. Once let in, that account stays in
 * for as long as the page is open, so a switch turned off meanwhile never takes away what a sale or a removal under way
 * shows; the page starts no new one.
 */
export function MarketplaceGate({ audience, emailTrading = false, ethereumByEmail = false, ethereumTrading = false, children }: { audience: MarketplaceAudience; emailTrading?: boolean; ethereumByEmail?: boolean; ethereumTrading?: boolean; children: ReactNode }) {
  const access = useMarketplaceAccess(audience);
  const email = useEmailTrading(null);
  const everyone = useMarketplaceAccess("everyone");
  const ethereumFlag = useRemoteFlagState(REMOTE_FLAG.ethereumByEmail);
  const tradingFlag = useRemoteFlagState(REMOTE_FLAG.emailTrading);
  const sends = useEthereumByEmail();
  const { account, session } = useShopWallet();
  const here = account?.toLowerCase() ?? null;
  const [admitted, setAdmitted] = useState<string | null>(null);
  const lets = (emailTrading && email === "on") || ((ethereumByEmail || (ethereumTrading && tradingFlag === true)) && everyone === "on" && sends);
  if (lets && here !== null && admitted !== here) setAdmitted(here);
  if (access === "on" || (here !== null && (admitted === here || lets))) return <>{children}</>;
  if (access === "pending" || (emailTrading && email === "pending")) return null;
  if (ethereumByEmail && session.kind === "web2" && (everyone === "pending" || ethereumFlag === null)) return null;
  if (ethereumTrading && session.kind === "web2" && ethereumFlag !== false && tradingFlag !== false && (everyone === "pending" || ethereumFlag === null || tradingFlag === null)) return null;
  return <Navigate to={shopPath("overview")} replace />;
}
