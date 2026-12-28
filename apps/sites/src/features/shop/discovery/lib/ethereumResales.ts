import { useShopQuery } from "@dcl/one-ui";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { fetchEthereumResalePrices } from "@shop/discovery/api";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import { isEthereumItem } from "@shop/discovery/lib/pricing";
import type { MarketplaceAccess } from "@shop/market/access-rule";
import { parseManaWei, type ManaWei } from "@shop/model/money";

import { shopReads } from "@/data/lib/shop/reads";
import { useEthereumByEmail } from "../../market/ethereum/capability";

/** Whether this visitor sees what owners resell on Ethereum: the rule of an item's own page there, which lists the copies. */
export function useEthereumResaleAccess(): MarketplaceAccess {
  const sendsOnEthereum = useEthereumByEmail();
  return useMarketplaceAccess("resales", { sendsOnEthereum });
}

const BATCH_MS = 10;
const BATCH_SIZE = 50;
type Waiter = { resolve: (wei: string | null) => void; reject: (error: unknown) => void };
let waiting = new Map<string, Waiter[]>();
let flush: ReturnType<typeof setTimeout> | null = null;

/** What an item's cheapest copy costs, or null. The cards of a page ask within one short window: one read per 50 items. */
function resalePrice(id: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    waiting.set(id, [...(waiting.get(id) ?? []), { resolve, reject }]);
    flush ??= setTimeout(() => {
      flush = null;
      const asked = waiting;
      waiting = new Map();
      const ids = [...asked.keys()];
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        fetchEthereumResalePrices(batch, shopReads()).then(
          (prices) => batch.forEach((key) => asked.get(key)!.forEach((w) => w.resolve(prices.get(key) ?? null))),
          (error: unknown) => batch.forEach((key) => asked.get(key)!.forEach((w) => w.reject(error))),
        );
      }
    }, BATCH_MS);
  });
}

/**
 * What the cheapest copy on sale of an item on Ethereum costs, for a card with no other price to show (`unpriced`): the row's
 * own answer, or a read of it where the row's route doesn't say. `reading` while that isn't known yet. Null for any other
 * item, and for who doesn't see resales.
 */
export function useEthereumResalePrice(item: CatalogItem, unpriced: boolean): { wei: ManaWei | null; reading: boolean } {
  const access = useEthereumResaleAccess();
  const resellable = unpriced && item.itemId != null && isEthereumItem(item);
  const shows = resellable && access === "on";
  const id = `${item.contractAddress}-${item.itemId}`.toLowerCase();
  const said = item.resaleFromWei;
  const read = useShopQuery(shows && said === undefined ? ["ethereum-resale-price", id] : null, () => resalePrice(id));
  // Who sees resales isn't known yet, and so neither is this one's price, unless its row says that no copy is on sale.
  if (!shows) return { wei: null, reading: resellable && access === "pending" && said !== null };
  if (said !== undefined) return { wei: parseManaWei(said), reading: false };
  return { wei: parseManaWei(read.data ?? null), reading: read.isLoading };
}
