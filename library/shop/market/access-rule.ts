// The Marketplace's rule, without React: who has it (market/access.tsx) and which cart lines are its. Kept apart so a
// host's own pages (sites) can apply it without the Shop's components.
import { assetKindOf } from "../discovery/cardPrice";
import type { CartLine } from "../model/purchase";
import { isEthereum, isPolygon } from "../model/chain";
import type { Session } from "../model/settlement";

/** Access stays pending while the wallet or flag could still change the answer. */
export type MarketplaceAccess = "pending" | "on" | "off";

/**
 * Who a Marketplace feature is for, with its rollout flag on:
 * - `everyone`: what only reads (rankings, accounts, shared favorites lists, LAND's page) and transferring what one owns;
 * - `mana`: what shows or spends MANA on Polygon (resales, offers): a web3 wallet session, or a web2 account holding
 *   Polygon MANA it can spend through the relay (`manaHeld`). A web2 account without MANA keeps the Credits Shop. What is
 *   sold on Ethereum (the page of one token or item there, and an item's card) counts an account that can pay for it
 *   there, from its own address, as a holder (`sendsOnEthereum`);
 * - `web3`: what a web3 wallet alone can do: anything else on Ethereum, which needs gas a web2 account cannot pay, and
 *   selling, accepting an offer and managing LAND;
 * - `resales` and `ethereumResales`: seeing, and keeping in the cart, what `mana` (resales, offers) and `web3` (NAME
 *   resales) buy. Whoever is in that audience, and a visitor who isn't signed in: they are asked to sign in when they buy
 *   or make an offer, and what they see from then on is their account's. A web2 account that can pay on Ethereum
 *   (`sendsOnEthereum`) sees NAME resales too.
 */
export type MarketplaceAudience = "everyone" | "mana" | "web3" | "resales" | "ethereumResales";

export function marketplaceAccess(
  flag: boolean | null,
  wallet: { session: Session; resolving: boolean; manaHeld?: boolean | null; sendsOnEthereum?: boolean },
  offered: boolean,
  audience: MarketplaceAudience,
): MarketplaceAccess {
  if (!offered || flag === false) return "off";
  if (wallet.resolving) return "pending";
  // A session that can never qualify is off at once, without waiting for the flag.
  const kind = wallet.session.kind;
  const seen = audience === "resales" || audience === "ethereumResales";
  const broad = audience === "everyone" || kind === "web3" || (seen && kind === "signedOut") || (audience === "ethereumResales" && kind === "web2" && wallet.sendsOnEthereum === true);
  const spendsMana = audience === "mana" || audience === "resales";
  const manaHeld = wallet.sendsOnEthereum ? true : wallet.manaHeld;
  if (!broad && (!spendsMana || kind !== "web2" || manaHeld === false)) return "off";
  if (flag === null) return "pending";
  if (broad) return "on";
  // A web2 account's MANA still being read is pending, not none: a gate holding the page then waits one balance read
  // instead of sending a holder away. A failed read is a `false` (mana-held.tsx), and inline actions hide while pending.
  return manaHeld === true ? "on" : manaHeld === null ? "pending" : "off";
}

/** A cart line the Marketplace sells: a resale (an existing token, LAND and NAME resale included) or a rental. A
 * collection item's mint and a NAME registration are the Shop's own. */
export function needsMarketplace(line: CartLine): boolean {
  if (line.listing.rentalId) return true;
  if (line.asset.token.kind === "item") return false;
  return !(assetKindOf(line.display.category ?? "") === "name" && !!line.listing.name);
}

/** A line saved in the cart before for an item on Ethereum, where only copies are sold (`isEthereumItem`). */
export function isEthereumItemLine(line: CartLine): boolean {
  return line.asset.token.kind === "item" && isEthereum(line.asset.chainId);
}

/** The listings a visitor is offered: every kind with the Marketplace, creators' primary sales only without it. */
export function listingTypeFor(marketplace: boolean): "primary" | undefined {
  return marketplace ? undefined : "primary";
}

/** Whether a listing row is a resale (a token someone owns), which only the Marketplace sells. */
export function isResale(row: { tokenId?: string | null; listingType?: string | null }): boolean {
  return !!row.tokenId || row.listingType === "secondary";
}

/**
 * The session the Marketplace sees: a web3 kind it may not use counts as web2 here. That is one the host only guessed
 * (a sign-in it never recorded, such as one shared from another site), or one with no wallet here to sign as it.
 * Signing elsewhere still uses the host's kind.
 */
export function marketplaceSession(session: Session, web3Usable: boolean): Session {
  return session.kind === "web3" && !web3Usable ? { kind: "web2", account: session.wallet } : session;
}

/** Who a Marketplace cart line is priced for: a Polygon resale spends Polygon MANA (`resales`); anything on Ethereum
 * (`ethereumResales`), or a rental, needs a web3 wallet. The web Shop buys such a line from its own page: its cart keeps one
 * saved before, unpriced, until it is removed. */
export function lineAudience(line: CartLine): "resales" | "ethereumResales" | "web3" {
  if (line.listing.rentalId) return "web3";
  return isPolygon(line.asset.chainId) ? "resales" : "ethereumResales";
}

/** Whether a token's transfer is relayed, so a web2 account's in-app signer may sign it: a Polygon collection's
 * wearable or emote. Anything else sends a transaction, which needs a web3 wallet's gas. */
export function relayedTransfer(token: { chainId: number; category: string }): boolean {
  return isPolygon(token.chainId) && (token.category === "wearable" || token.category === "emote");
}

/** What an email account may do with a resale of its own on Polygon behind `dapps-shop-email-trading`: list a token it holds,
 * change the price of its listing, take the listing down, or accept an offer on it. What it does on Ethereum is in
 * `lib/ethereumActions.ts`. */
export type EmailTradeOp = "sell" | "editPrice" | "removeListing" | "acceptOffer";

/**
 * Whether an email account may do an `EmailTradeOp` on the web Shop: `marketplace` is its access as `marketplaceAccess`
 * answers it for the `everyone` audience (so the Marketplace's own switch, the host's resales and the wallet's readiness
 * still hold: only the audience is relaxed), `flag` the email trading switch (null while unread, which grants nothing), and
 * `managedSigner` whether this page holds the account's in-app signer, established, not guessed. The token is the page's
 * to check (`emailTradingToken`).
 */
export function emailTradingAccess(marketplace: MarketplaceAccess, flag: boolean | null, session: Session, managedSigner: boolean): MarketplaceAccess {
  if (marketplace === "off" || flag === false || session.kind !== "web2" || !managedSigner) return "off";
  return marketplace === "pending" || flag === null ? "pending" : "on";
}

/** The tokens an email account sells, re-prices and takes down: a Polygon collection's wearable or emote, as it transfers them. */
export function emailTradingToken(token: { chainId: number; category: string }): boolean {
  return relayedTransfer(token);
}

/** Whether a bid on this asset is relayed, so a web2 account's in-app signer may place or cancel it: a Polygon bid, an
 * off-chain trade whose MANA approval is a meta-transaction. An Ethereum bid isn't: a web3 wallet pays its gas, and so does
 * an email account that can send there, on the token's own page (`sendsOnEthereum`). */
export function relayedBid(asset: { chainId: number }): boolean {
  return isPolygon(asset.chainId);
}
