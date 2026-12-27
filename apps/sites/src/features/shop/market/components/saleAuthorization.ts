// What a wallet's owner authorizes before a sale, as the steps of an accepted offer and of a listing say it: the marketplace
// may move every item of the token's collection, which outlives the sale it was given for.

import type { ShopPermission } from "@dcl/one-ui";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { chainLabel, isPolygon, type ChainId } from "@shop/model/chain";
import type { TokenRecord } from "./TokenAction";

type Sold = Pick<TokenRecord, "category" | "chainId">;

/** LAND and NAMEs, each with the name its owner reads for all of them. An item's owner reads "this collection". */
const NAMED: Partial<Record<string, { sells: "parcel" | "estate" | "name"; all: string }>> = {
  parcel: { sells: "parcel", all: "your parcels" },
  estate: { sells: "estate", all: "your Estates" },
  ens: { sells: "name", all: "your NAMEs" },
};

/** The permission `marketplace`, named `name`, needs to take `token`. */
export function salePermission(token: Sold, { name, address }: { name: string; address: string }): ShopPermission {
  return {
    of: "collection",
    sells: NAMED[token.category]?.sells,
    contract: { name, href: explorerAddressUrl(token.chainId, address) ?? undefined },
    chain: chainLabel(token.chainId),
    networkFee: !isPolygon(token.chainId as ChainId),
  };
}

/** What the marketplace may still take of the owner's, as a sentence says it. */
export const stillMoves = (token: Sold): string => NAMED[token.category]?.all ?? "your items in this collection";

/** What stays once the owner authorized it and the sale didn't go on. */
export function staysAuthorized(token: Sold): string {
  return `The Marketplace stays authorized for ${NAMED[token.category]?.all ?? "this collection"}. You can turn that off in Settings.`;
}
