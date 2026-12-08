// The Marketplace's rule, without React: who has it (market/access.tsx) and which cart lines are its. Kept apart so a
// host's own pages (sites) can apply it without the Shop's components.
import { assetKindOf } from "../discovery/cardPrice";
import type { CartLine } from "../model/purchase";
import type { Session } from "../model/settlement";

export type MarketplaceAccess = "pending" | "on" | "off";

export function marketplaceAccess(flag: boolean | null, wallet: { session: Session; resolving: boolean }, offered: boolean): MarketplaceAccess {
  if (!offered || flag === false) return "off";
  if (flag === null || wallet.resolving) return "pending";
  return wallet.session.kind === "web3" ? "on" : "off";
}

export function needsMarketplace(line: CartLine): boolean {
  if (line.listing.rentalId) return true;
  if (line.asset.token.kind === "item") return false;
  return !(assetKindOf(line.display.category ?? "") === "name" && !!line.listing.name);
}

export function listingTypeFor(marketplace: boolean): "primary" | undefined {
  return marketplace ? undefined : "primary";
}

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
