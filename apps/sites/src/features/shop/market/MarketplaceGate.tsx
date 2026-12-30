import { useState, type ReactNode } from "react";
import { Navigate } from "react-router";
import { shopPath } from "@shop/route-pages";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { MarketplaceAudience } from "@shop/market/access-rule";

import { useEmailTrading } from "./emailTrading";
import { useEthereumByEmail } from "./ethereum/capability";
import { useEthereumAfterSignIn, useSignerAway } from "./signerAway";

/**
 * A Marketplace page for `audience` (market/access-rule.ts): nothing while pending, the Shop's overview when it is off
 * for this visitor. `emailTrading`: an email account may also open it while the web Shop lets it trade its own resales
 * (`useEmailTrading`; the page checks its token), on Ethereum too, and `ethereumByEmail` while it can send on Ethereum from
 * its own address (`useEthereumByEmail`), which taking a listing down there needs and nothing more. An `emailTrading` page
 * also opens to an account whose signer isn't here (`signerAway.ts`), a wallet's too: its dialog says what to do first. Once
 * let in, that account stays in for as long as the page is open, so a switch turned off meanwhile never takes away what a
 * sale or a removal under way shows; the page starts no new one. `signsInAgain`: an `ethereumByEmail` page opens to an email
 * account whose signer isn't here too. `signedOut`: a signed-out visitor opens it too while the
 * Marketplace is on, and the page asks it to sign in before anything is sent.
 */
export function MarketplaceGate({ audience, emailTrading = false, ethereumByEmail = false, signsInAgain = emailTrading, signedOut = false, children }: { audience: MarketplaceAudience; emailTrading?: boolean; ethereumByEmail?: boolean; signsInAgain?: boolean; signedOut?: boolean; children: ReactNode }) {
  const access = useMarketplaceAccess(audience);
  const email = useEmailTrading(null);
  const everyone = useMarketplaceAccess("everyone");
  const ethereumFlag = useRemoteFlagState(REMOTE_FLAG.ethereumByEmail);
  const sends = useEthereumByEmail();
  const sendsAfterSignIn = useEthereumAfterSignIn();
  const walletAway = useSignerAway() === "web3";
  const { account, session } = useShopWallet();
  const here = account?.toLowerCase() ?? null;
  const [admitted, setAdmitted] = useState<string | null>(null);
  const lets =
    (emailTrading && (email === "on" || (walletAway && everyone === "on"))) ||
    (ethereumByEmail && everyone === "on" && (sends || (signsInAgain && sendsAfterSignIn)));
  const visitor = signedOut && session.kind === "signedOut";
  if (lets && here !== null && admitted !== here) setAdmitted(here);
  if (access === "on" || (here !== null && (admitted === here || lets)) || (visitor && everyone === "on")) return <>{children}</>;
  if (access === "pending" || (visitor && everyone === "pending") || (emailTrading && (email === "pending" || (walletAway && everyone === "pending")))) return null;
  if (ethereumByEmail && session.kind === "web2" && (everyone === "pending" || ethereumFlag === null)) return null;
  return <Navigate to={shopPath("overview")} replace />;
}
