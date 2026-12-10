// The Marketplace's rule, without React: who has it (market/access.tsx) and which cart lines are its. Kept apart so a
// host's own pages (sites) can apply it without the Shop's components.
import { assetKindOf } from "../discovery/cardPrice";
import type { CartLine } from "../model/purchase";
import type { Session } from "../model/settlement";

/** `pending` while the flag has not answered or the wallet session is still being read back: show neither. */
export type MarketplaceAccess = "pending" | "on" | "off";

/**
 * Who a Marketplace feature is for, with its rollout flag on:
 * - `everyone`: what only reads (rankings, accounts, shared favorites lists, LAND's page) and transferring what one owns;
 * - `mana`: what shows or spends MANA on Polygon (resales, offers): a web3 wallet session, or a web2 account holding
 *   Polygon MANA it can spend through the relay (`manaHeld`). A web2 account without MANA keeps the Credits Shop;
 * - `web3`: what a web3 wallet alone can do: anything on Ethereum, which needs gas a web2 account cannot pay, and
 *   selling, accepting an offer and managing LAND.
 */
export type MarketplaceAudience = "everyone" | "mana" | "web3";

export function marketplaceAccess(
  flag: boolean | null,
  wallet: { session: Session; resolving: boolean; manaHeld?: boolean | null },
  offered: boolean,
  audience: MarketplaceAudience = "mana",
): MarketplaceAccess {
  if (!offered || flag === false) return "off";
  if (flag === null || wallet.resolving) return "pending";
  if (audience === "everyone" || wallet.session.kind === "web3") return "on";
  // A web2 account's MANA still being read counts as none: most hold none, and their pages should not wait on it.
  return audience === "mana" && wallet.session.kind === "web2" && wallet.manaHeld === true ? "on" : "off";
}

/** A cart line the Marketplace sells: a resale (an existing token, LAND and NAME resale included) or a rental. A
 * collection item's mint and a NAME registration are the Shop's own. */
export function needsMarketplace(line: CartLine): boolean {
  if (line.listing.rentalId) return true;
  if (line.asset.token.kind === "item") return false;
  return !(assetKindOf(line.display.category ?? "") === "name" && !!line.listing.name);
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
