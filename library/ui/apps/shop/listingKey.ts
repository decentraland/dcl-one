// An item in the in-world Shop is its id on its network: one contract and item id can name an item on Ethereum and
// another on Polygon (the catalogue lists both under the same id), so the panel, the try-on and the emote playing tell
// them apart by both.

import { catalogNetwork, type CatalogItem } from '@shop/discovery/lib/catalogItem'

type Listing = Pick<CatalogItem, 'id' | 'chainId' | 'network'>

/** The item's id on its network, as one string (the try-on and the emote playing keep it). */
export const listingKey = (item: Listing): string => `${catalogNetwork(item) ?? ''}:${item.id}`

/** Whether two rows are the same item: the same id on the same network. */
export const sameListing = (a: Listing, b: Listing): boolean => listingKey(a) === listingKey(b)

/** Whether two rows of one item charge the same: its credits, its compare-at (a sale's), its MANA and the trade it buys. */
export const samePrice = (a: CatalogItem, b: CatalogItem): boolean =>
  a.priceCredits === b.priceCredits &&
  (a.compareAtCredits ?? null) === (b.compareAtCredits ?? null) &&
  (a.manaWei ?? null) === (b.manaWei ?? null) &&
  (a.tradeId ?? null) === (b.tradeId ?? null)
