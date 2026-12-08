
import { RAIL_KEYS, readDeals, readListings, readTrending } from "@shop/discovery/overviewRails";
import { shopFlags } from "@dcl/one-ui/apps/shop/flags";
import { remoteFlagsPrimed } from "@dcl/one-ui/apps/shop/remote-flags";
import { prefetchShopQuery } from "@dcl/one-ui";
import { shopReadsAfter } from "@/data/lib/shop/reads";

/** Sends the rails' reads before the page mounts, under the keys they read, so they travel with the route's requests.
 * Trending shows for a visitor without the Marketplace. Best Deals waits for creator sales: deals read with the switch off lack sale prices.
 */
export function prefetchOverviewRails(flags: Promise<unknown>): void {
  const reads = shopReadsAfter(flags);
  prefetchShopQuery(RAIL_KEYS.listings, (signal) => readListings(reads(signal)));
  prefetchShopQuery(RAIL_KEYS.trending("primary"), (signal) => readTrending("primary", reads(signal)));
  const deals = () => {
    if (shopFlags().creatorSales) prefetchShopQuery(RAIL_KEYS.deals, (signal) => readDeals(reads(signal)));
  };
  if (remoteFlagsPrimed()) deals();
  else void flags.then(deals, () => {});
}
