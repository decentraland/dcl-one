import { useState, type ReactNode } from "react";
import { Navigate } from "react-router";
import { shopPath } from "@shop/route-pages";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { MarketplaceAudience } from "@shop/market/access-rule";

import { useEmailTrading } from "./emailTrading";

/**
 * A Marketplace page for `audience` (market/access-rule.ts): nothing while pending, the Shop's overview when it is off
 * for this visitor. `emailTrading`: an email account may also open it while the web Shop lets it trade its own resales
 * (`useEmailTrading`; the page checks its token). Once let in, that account stays in for as long as the page is open, so
 * a switch turned off meanwhile never takes away what a sale or a removal under way shows; the page starts no new one.
 */
export function MarketplaceGate({ audience, emailTrading = false, children }: { audience: MarketplaceAudience; emailTrading?: boolean; children: ReactNode }) {
  const access = useMarketplaceAccess(audience);
  const email = useEmailTrading(null);
  const { account } = useShopWallet();
  const here = account?.toLowerCase() ?? null;
  const [admitted, setAdmitted] = useState<string | null>(null);
  if (emailTrading && email === "on" && here !== null && admitted !== here) setAdmitted(here);
  if (access === "on" || (emailTrading && here !== null && (admitted === here || email === "on"))) return <>{children}</>;
  if (access === "pending" || (emailTrading && email === "pending")) return null;
  return <Navigate to={shopPath("overview")} replace />;
}
