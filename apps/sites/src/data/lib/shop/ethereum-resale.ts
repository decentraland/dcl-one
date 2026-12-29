// What an item on Ethereum is resold for, for the cards whose catalogue row doesn't say.
import { useShopQuery } from "@dcl/one-ui";
import { fetchEthereumResalePrices, RESOLD_OTHERWISE } from "@shop/discovery/api";
import { batched } from "@shop/discovery/lib/batched";

import { shopReads } from "./reads";

/** What an item's cheapest copy costs, or null: one read per 50 of a page's items. */
const resalePrice = batched((ids) => fetchEthereumResalePrices(ids, shopReads()), 50);

/**
 * What the cheapest copy on sale of an item on Ethereum costs, in wei: null when none is, and undefined while that isn't
 * known, with its first read under way or its last one failed, whatever an earlier one said, until one succeeds. Nor is it for a
 * copy that isn't priced in MANA. Nothing is read for no item.
 */
export function useEthereumResale(item: { contractAddress: string; itemId?: string | null } | null): string | null | undefined {
  const id = item && `${item.contractAddress}-${item.itemId}`.toLowerCase();
  const { data, isOutdated } = useShopQuery(id ? ["ethereum-resale-price", id] : null, () => resalePrice(id!));
  return isOutdated || data === RESOLD_OTHERWISE ? undefined : data;
}
