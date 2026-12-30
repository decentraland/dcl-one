// Whether the web Shop lets the signed-in email account sell, re-price or take down its own resale, or accept an offer on it
// (`dapps-shop-email-trading`, market/access-rule.ts `emailTradingAccess`). The screens gate on it. The account's in-app
// signer holds the same switch where it signs (`resaleAuthority.ts`): a screen that shows the buttons can still be refused
// a signature, never the other way round.

import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { REMOTE_FLAG, useRemoteFlag, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";

import { friendlyError, reportedText } from "@shop/checkout/lib/errors";
import { emailTradingAccess, emailTradingToken, marketplaceSession, type MarketplaceAccess } from "@shop/market/access-rule";

import { managedSignIn } from "@/data/lib/auth/typed-data";
import { landChainId } from "@/data/lib/shop/land-chain";
import { soldCollections } from "@shop/market/lib/sendable";
import { useSendsOnEthereum } from "../detail/lib/useEthereumPay";
import { useEthereumAfterSignIn, useSignerAway } from "./signerAway";
import { WalletAccountChangedError } from "./lib/tx";

/**
 * For the signed-in account, per render: "on" only for an email account signed in here with its in-app signer, or one whose
 * signer is gone and signs in again first (`signerAway.ts`), while the Marketplace is on for everyone and the switch is on;
 * "pending" while either is unread. `token`: the resale in question,
 * which must be a Polygon collection's wearable or emote; null for a page that checks its token itself.
 */
export function useEmailTrading(token: { chainId: number; category: string } | null): MarketplaceAccess {
  // The Marketplace's own switch, capability and wallet readiness, for its widest audience: only the audience is relaxed.
  const marketplace = useMarketplaceAccess("everyone");
  const flag = useRemoteFlagState(REMOTE_FLAG.emailTrading);
  const wallet = useShopWallet();
  const session = marketplaceSession(wallet.session, wallet.host?.web3Usable !== false);
  const away = useSignerAway() === "managed";
  const signs = wallet.host?.walletKind === "managed" && session.kind === "web2" && (away || managedSignIn(session.account) !== null);
  const access = emailTradingAccess(marketplace, flag, session, signs);
  return access !== "off" && token !== null && !emailTradingToken(token) ? "off" : access;
}

/**
 * Whether the signed-in email account sells `token`, one on Ethereum, from its own address: it can send there, the token's
 * collection is one it sells from, and the email trading switch is on. The sender holds the switch too (`market/ethereum/defaultSender.ts`).
 */
export function useTradesOnEthereum(token: { chainId: number; contractAddress: string } | null): boolean {
  const sends = useSendsOnEthereum(token);
  return useSoldByEmail(token) && sends;
}

/** The same once it signs in again, for an account whose signer is gone (`signerAway.ts`): its actions show, and ask for that first. */
export function useTradesAfterSignIn(token: { chainId: number; contractAddress: string } | null): boolean {
  const sends = useEthereumAfterSignIn();
  return useSoldByEmail(token) && sends;
}

/** Whether `token` is one on Ethereum of a collection an email account sells from, while the switch is on. */
function useSoldByEmail(token: { chainId: number; contractAddress: string } | null): boolean {
  const on = useRemoteFlag(REMOTE_FLAG.emailTrading);
  const marketplace = useMarketplaceAccess("everyone");
  return on && marketplace === "on" && !!token && token.chainId === landChainId() && soldCollections(token.chainId).includes(token.contractAddress.toLowerCase());
}

/**
 * Whether an email account (`relaysOnly`) holds a resale the web Shop lets such an account trade, while it doesn't let it
 * now (`trading`, from `useEmailTrading`): what it can't do is said as such, never as a web3 wallet to connect, since
 * another wallet doesn't hold the item.
 */
export function emailTradingStopped(relaysOnly: boolean, trading: MarketplaceAccess, token: { chainId: number; category: string }): boolean {
  return relaysOnly && trading !== "on" && emailTradingToken(token);
}

/**
 * `friendlyError` for a step an email account's in-app wallet signs. Its refusals carry a wallet's "unauthorized" code
 * (4100), but no wallet is there to unlock, nor to switch to another account: they read as `fallback`, like any other
 * step that didn't go on.
 */
export function inAppFailureText(error: unknown, fallback: string): string {
  return error instanceof WalletAccountChangedError || (error as { code?: unknown } | null)?.code === 4100 ? (reportedText(error) ?? fallback) : friendlyError(error, fallback);
}
