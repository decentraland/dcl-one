import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { fetchCatalogItems, fetchItemsNotForSale, fetchItemsOnSale, RESOLD_OTHERWISE } from "@shop/discovery/api";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import { SORTS, UNSOLD_SORTS, type FilterStatus } from "@shop/discovery/lib/itemsGrid";
import { isEthereumItem } from "@shop/discovery/lib/pricing";
import type { MarketplaceAccess } from "@shop/market/access-rule";
import { parseManaWei, type ManaWei } from "@shop/model/money";

import { useEthereumResale } from "@/data/lib/shop/ethereum-resale";
import { useEthereumByEmail } from "../../market/ethereum/capability";

/** Whether this visitor sees what owners resell on Ethereum: the rule of an item's own page there, which lists the copies. */
export const useEthereumResaleAccess = (): MarketplaceAccess => useResaleAccess("resales");

/** Whether this visitor sees NAME resales, which are all on Ethereum: a web3 wallet, a visitor who isn't signed in, or an email account that can pay there. */
export const useNameResaleAccess = (): MarketplaceAccess => useResaleAccess("ethereumResales");

function useResaleAccess(audience: "resales" | "ethereumResales"): MarketplaceAccess {
  const sendsOnEthereum = useEthereumByEmail();
  const access = useMarketplaceAccess(audience, { sendsOnEthereum });
  const { session } = useShopWallet();
  // An email account that would see none may still see them, by a switch that hasn't been read.
  const unread = useRemoteFlagState(REMOTE_FLAG.ethereumByEmail) === null;
  return access === "off" && unread && session.kind === "web2" ? "pending" : access;
}

/**
 * How a creator's or a collection's items under `status` are read. The catalogue doesn't count resales, the only sales on Ethereum:
 * for who sees them, what is on sale and what isn't come from each network's own list (`split`), once it is known who does (`waiting`).
 * No emote is on Ethereum.
 */
export function useItemsBySale(status: FilterStatus, category: string) {
  const resales = useEthereumResaleAccess();
  const split = resales !== "off" && status !== "all" && category !== "emote";
  const unsold = split && status === "not_for_sale";
  return { split, waiting: split && resales === "pending", sortOptions: unsold ? UNSOLD_SORTS : SORTS, fetchItems: !split ? fetchCatalogItems : unsold ? fetchItemsNotForSale : fetchItemsOnSale };
}

/**
 * What the cheapest copy on sale of an item on Ethereum costs, for a card with no other price to show (`unpriced`): the row's
 * own answer, or a read of it where the row's route doesn't say. `unknown` until that answers, and when it couldn't be read:
 * the row's answer too, once reading its grid again failed (`outdated`), until a read of it succeeds. Nor is a price that isn't in
 * MANA. Null for any other item, and for who doesn't see resales.
 */
export function useEthereumResalePrice(item: CatalogItem, unpriced: boolean, outdated = false): { wei: ManaWei | null; unknown: boolean } {
  const access = useEthereumResaleAccess();
  const resellable = unpriced && item.itemId != null && isEthereumItem(item);
  const said = item.resaleFromWei;
  const read = useEthereumResale(resellable && access === "on" && said === undefined ? item : null);
  if (!resellable || access === "off") return { wei: null, unknown: false };
  // Who sees resales isn't known yet, and so neither is this one's price, unless its row says that no copy is on sale.
  if (access === "pending") return { wei: null, unknown: outdated || said !== null };
  const wei = said === undefined ? read : outdated ? undefined : said;
  return wei === undefined || wei === RESOLD_OTHERWISE ? { wei: null, unknown: true } : { wei: parseManaWei(wei), unknown: false };
}
