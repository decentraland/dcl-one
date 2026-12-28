// What an account authorizes before a sale, as the steps of an accepted offer and of a listing say it: the marketplace may
// move every item of the token's collection, which outlives the sale it was given for. And the same before LAND is rented out.

import { ShopContractLink, type ShopPermission } from "@dcl/one-ui";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { landNetwork } from "@shop/land/contracts";
import { chainLabel, isPolygon, type ChainId } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import type { ReactNode } from "react";
import type { TokenRecord } from "./TokenAction";

type Sold = Pick<TokenRecord, "category" | "chainId">;

/** LAND and NAMEs, each with the name its owner reads for all of them. An item's owner reads "this collection". */
const NAMED: Partial<Record<string, { sells: "parcel" | "estate" | "name"; all: string }>> = {
  parcel: { sells: "parcel", all: "your parcels" },
  estate: { sells: "estate", all: "your Estates" },
  ens: { sells: "name", all: "your NAMEs" },
};

/** The permission `marketplace`, named `name`, needs to take `token`. `item`: its name, when no screen before the steps showed it. */
export function salePermission(token: Sold, { name, address }: { name: string; address: string }, item?: ReactNode): ShopPermission {
  return {
    of: "collection",
    sells: NAMED[token.category]?.sells,
    item,
    contract: { name, href: explorerAddressUrl(token.chainId, address) ?? undefined },
    chain: chainLabel(token.chainId),
    networkFee: !isPolygon(token.chainId as ChainId),
  };
}

/** The permission the Rentals contract needs to take a LAND as somebody rents it. */
export function rentalPermission(land: Sold): ShopPermission {
  return {
    of: "rentals",
    rents: land.category === "estate" ? "estate" : "parcel",
    contract: { name: "Decentraland Rentals contract", href: explorerAddressUrl(land.chainId, landNetwork(land.chainId).rentals) ?? undefined },
    chain: chainLabel(land.chainId),
    networkFee: true,
  };
}

/** The token isn't the account's any more. */
export class TokenMovedError extends Error {
  override name = "TokenMovedError";
}

/** What a wallet's owner authorized for a sale that another listing then held back. */
export function StillMoves({ token }: { token: Sold }) {
  return (
    <>
      The Marketplace can still move {NAMED[token.category]?.all ?? "your items in this collection"}. You can turn that off in the{" "}
      <ShopContractLink name="Shop settings" href={shopPath("settings")} />.
    </>
  );
}

/** What stays once the owner authorized it and the sale didn't go on. */
export function staysAuthorized(token: Sold): string {
  return `The Marketplace stays authorized for ${NAMED[token.category]?.all ?? "this collection"}. You can turn that off in Settings.`;
}
