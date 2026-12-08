import { getContentsStorageUrl } from './builder'
import {
  discountedCredits,
  discountedManaWei,
  takesDiscount,
  type DiscountReachOptions
} from './collectionDiscount'
import type { Collection } from './collections'
import { getItemSales, type Item } from './items'
import { creditsForUsdWei } from './publishFee'
import type { ItemListing } from './listings'

export type SaleItem = {
  key: string
  name: string
  thumbnail: string
  priceCredits: number | null
  manaWei?: bigint
  state: 'discounted' | 'classic' | 'unlisted'
  mana?: boolean
  remainingSupply: number
}

export type SaleableCollection = {
  contractAddress: string
  collectionId: string
  itemCount: number
  name: string
  listedCount: number
  manaRate?: bigint
  items: SaleItem[]
}

export function manaToCredits(manaWei: bigint, rate: bigint): number {
  return Math.max(1, creditsForUsdWei((manaWei * rate) / 10n ** 18n))
}

export type SaleableOptions = DiscountReachOptions & {
  manaRate?: bigint
}

export function toSaleableCollection(
  collection: Collection,
  items: Item[],
  listings: Map<string, ItemListing>,
  options: SaleableOptions
): SaleableCollection {
  const saleItems: SaleItem[] = []
  for (const item of items) {
    const sales = getItemSales(item)
    const remainingSupply = sales ? sales.maxSupply - sales.minted : 0
    if (remainingSupply <= 0) continue
    const listing = item.tokenId ? listings.get(item.tokenId) : undefined
    const thumbnailHash = item.contents[item.thumbnail]
    const base = {
      key: `${collection.contractAddress}-${item.tokenId ?? item.id}`,
      name: item.name,
      thumbnail: thumbnailHash ? getContentsStorageUrl(thumbnailHash) : '',
      remainingSupply
    }
    if (!listing) {
      saleItems.push({ ...base, priceCredits: null, state: 'unlisted' })
    } else if (!takesDiscount(listing, options)) {
      saleItems.push({ ...base, priceCredits: null, state: 'classic' })
    } else if (listing.currency === 'credits') {
      saleItems.push({ ...base, priceCredits: listing.credits, state: 'discounted' })
    } else {
      const priceCredits = options.manaRate ? manaToCredits(listing.manaWei, options.manaRate) : null
      saleItems.push({ ...base, priceCredits, manaWei: listing.manaWei, state: 'discounted', mana: true })
    }
  }
  return {
    contractAddress: collection.contractAddress ?? '',
    collectionId: collection.id,
    itemCount: collection.itemCount,
    name: collection.name,
    listedCount: saleItems.filter(item => item.state === 'discounted').length,
    manaRate: options.manaRate,
    items: saleItems
  }
}

/** What a discounted item sells for in credits, as a buyer sees it: a MANA listing is discounted in MANA first, then converted, so the quote never exceeds the coupon's yield. Null without a credits price. */
export function discountedPriceCredits(item: SaleItem, pct: number, manaRate: bigint | undefined): number | null {
  if (item.manaWei !== undefined && manaRate) return manaToCredits(discountedManaWei(item.manaWei, pct), manaRate)
  return item.priceCredits === null ? null : discountedCredits(item.priceCredits, pct)
}
