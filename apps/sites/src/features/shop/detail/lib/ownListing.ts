import { isResale } from "@shop/market/access-rule";
import type { UnifiedListing } from "@shop/discovery/api";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import type { ItemListed } from "../../market/lib/confirmed-sales";

/**
 * An item's listing as the page shows it: the read one, unless it was taken down here (`cancelled`); and with no sale of its
 * creator's read, the one they just made here (`listed`), over `item`, what the page knows of the item without a listing.
 */
export function shownListing(read: UnifiedListing | null, cancelled: boolean, listed: ItemListed | undefined, item: CatalogItem): UnifiedListing | null {
  const live = cancelled ? null : read;
  if (!listed || (live && !isResale(live))) return live;
  return { ...item, listingType: "primary", tradeId: listed.tradeId, priceCredits: listed.priceCredits, manaWei: null, acquisition: "trade", source: "native", onSale: true };
}
