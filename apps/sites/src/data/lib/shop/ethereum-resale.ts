// What an item on Ethereum is resold for, for the cards whose catalogue row doesn't say.
import { useShopQuery } from "@dcl/one-ui";
import { fetchEthereumResalePrices } from "@shop/discovery/api";

import { shopReads } from "./reads";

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
 * What the cheapest copy on sale of an item on Ethereum costs, in wei: null when none is, and undefined while that isn't
 * known, with its first read under way or its last one failed, whatever an earlier one said, until one succeeds. Nothing is read
 * for no item.
 */
export function useEthereumResale(item: { contractAddress: string; itemId?: string | null } | null): string | null | undefined {
  const id = item && `${item.contractAddress}-${item.itemId}`.toLowerCase();
  const { data, isOutdated } = useShopQuery(id ? ["ethereum-resale-price", id] : null, () => resalePrice(id!));
  return isOutdated ? undefined : data;
}
