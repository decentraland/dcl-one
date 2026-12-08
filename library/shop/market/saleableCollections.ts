// from: shop@94584a5c:app/src/lib/saleableCollections.ts
import type { CollectionSaleState, PublishableItem } from './collections'

export type SaleItem = {
  key: string
  name: string
  thumbnail: string
  priceCredits: number | null
  state: 'discounted' | 'classic' | 'unlisted'
  remainingSupply: number
}

export type SaleableCollection = {
  contractAddress: string
  name: string
  listedCount: number
  examplePriceCredits: number | null
  items: SaleItem[]
}

export function toSaleableCollections(
  items: PublishableItem[],
  saleState: Record<string, CollectionSaleState> | undefined
): SaleableCollection[] {
  const byAddress = new Map<string, SaleableCollection>()

  for (const item of items) {
    if (item.remainingSupply <= 0) continue
    const sale = saleState?.[`${item.contractAddress}-${item.blockchainItemId}`]
    // Three states, because "on sale" is not one thing here: a discount re-prices the Shop's own credit
    // listings, so an item still quoted in MANA cannot take one — but it IS listed, and the review has to
    // say that rather than call it not for sale.
    const state = !sale?.isOnSale ? 'unlisted' : sale.manaWei ? 'classic' : 'discounted'
    const listedInCredits = state === 'discounted'
    const key = item.contractAddress.toLowerCase()
    const entry = byAddress.get(key) ?? {
      contractAddress: key,
      name: item.collectionName,
      listedCount: 0,
      examplePriceCredits: null,
      items: []
    }
    entry.items.push({
      key: `${key}-${item.blockchainItemId}`,
      name: item.name,
      thumbnail: item.thumbnail,
      priceCredits: listedInCredits && sale ? sale.priceCredits : null,
      state,
      remainingSupply: item.remainingSupply
    })
    if (listedInCredits && sale) {
      entry.listedCount += 1
      entry.examplePriceCredits = Math.max(entry.examplePriceCredits ?? 0, sale.priceCredits)
    }
    byAddress.set(key, entry)
  }

  return [...byAddress.values()].filter(c => c.listedCount > 0 || c.items.some(i => i.state === 'classic'))
}
