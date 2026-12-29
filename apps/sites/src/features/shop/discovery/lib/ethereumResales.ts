import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import { isEthereumItem } from "@shop/discovery/lib/pricing";
import type { MarketplaceAccess } from "@shop/market/access-rule";
import { parseManaWei, type ManaWei } from "@shop/model/money";

import { useEthereumResale } from "@/data/lib/shop/ethereum-resale";
import { useEthereumByEmail } from "../../market/ethereum/capability";

/** Whether this visitor sees what owners resell on Ethereum: the rule of an item's own page there, which lists the copies. */
export function useEthereumResaleAccess(): MarketplaceAccess {
  const sendsOnEthereum = useEthereumByEmail();
  return useMarketplaceAccess("resales", { sendsOnEthereum });
}

/**
 * What the cheapest copy on sale of an item on Ethereum costs, for a card with no other price to show (`unpriced`): the row's
 * own answer, or a read of it where the row's route doesn't say. `unknown` until that answers, and when it couldn't be read:
 * the row's answer too, once reading its grid again failed (`outdated`), until a read of it succeeds. Null for any other item, and for who doesn't see
 * resales.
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
  return { wei: parseManaWei(wei ?? null), unknown: wei === undefined };
}
