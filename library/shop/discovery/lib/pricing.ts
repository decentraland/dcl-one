// from: shop@94584a5c:app/src/lib/pricing.ts

import { isEthereum } from "../../model/chain";

/** Whether a row is an item on Ethereum, not a copy of it. No contract sells items new there: the marketplaces on
 * Ethereum settle tokens only. */
export function isEthereumItem(row: { tokenId?: string | null; listingType?: string | null; chainId: number }): boolean {
  return !row.tokenId && row.listingType !== "secondary" && isEthereum(row.chainId);
}

/** Whether a listing row is for sale at all, independent of how it is paid: a CollectionStore mint has no trade and is for
 * sale while it has stock. */
export function isListingForSale(row: {
  tokenId?: string | null;
  listingType?: string | null;
  chainId: number;
  tradeId?: string | null;
  acquisition?: "trade" | "store" | null;
  available?: number | null;
}): boolean {
  if (isEthereumItem(row)) return false;
  if (row.acquisition === "store") return (row.available ?? 0) > 0;
  return !!row.tradeId;
}
