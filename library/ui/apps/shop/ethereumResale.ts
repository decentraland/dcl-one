// What an item on Ethereum is resold for, for its card and panel in world. Nothing sells one new there, so to who sees
// resales its card says what the cheapest copy on sale costs, in MANA, as the web Shop's does (`fetchEthereumResalePrices`);
// to anyone else it stays "Not for sale". The cards of a page ask within one short window, so a page is one read, and the
// panel reads the answer its card already has.

import { useQuery } from '@tanstack/react-query'
import { fetchEthereumResalePrices } from '@shop/discovery/api'
import type { CardPrice } from '@shop/discovery/cardPrice'
import type { CatalogItem } from '@shop/discovery/lib/catalogItem'
import { isEthereumItem } from '@shop/discovery/lib/pricing'
import { parseManaWei, type ManaWei } from '@shop/model/money'
import { shopReads } from '@shop-host'

export const ETHEREUM_RESALE_KEY = ['shop', 'ethereum-resale'] as const

const BATCH_MS = 10
/** The most items one read asks for (a page holds 48). */
const BATCH_SIZE = 50
type Waiter = { resolve: (wei: string | null) => void; reject: (error: unknown) => void }
let waiting = new Map<string, Waiter[]>()
let flush: ReturnType<typeof setTimeout> | null = null

/** What an item's cheapest copy on sale costs, in wei, or null when none is; the items asked within one window share a read. */
function cheapestCopy(id: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    waiting.set(id, [...(waiting.get(id) ?? []), { resolve, reject }])
    flush ??= setTimeout(() => {
      flush = null
      const asked = waiting
      waiting = new Map()
      const ids = [...asked.keys()]
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE)
        fetchEthereumResalePrices(batch, shopReads()).then(
          (prices) => batch.forEach((key) => asked.get(key)!.forEach((w) => w.resolve(prices.get(key) ?? null))),
          (error: unknown) => batch.forEach((key) => asked.get(key)!.forEach((w) => w.reject(error)))
        )
      }
    }, BATCH_MS)
  })
}

/** The item's ID among the resale prices (`<contract>-<itemId>`, lowercased); null for an item not on Ethereum. */
const resaleId = (item: CatalogItem): string | null =>
  item.itemId != null && isEthereumItem(item) ? `${item.contractAddress}-${item.itemId}`.toLowerCase() : null

export type EthereumResale = {
  /** The cheapest copy on sale, in MANA; null when none is. */
  wei: ManaWei | null
  /** Not known: its read is under way, or the last one failed, whatever an earlier one said. */
  unknown: boolean
}

/**
 * What owners resell an item on Ethereum for, to who sees resales (`resales`, the Marketplace's audience in world). Null for
 * any other item and for anyone else: its card keeps its own price.
 */
export function useEthereumResale(item: CatalogItem, resales: boolean): EthereumResale | null {
  const id = resales ? resaleId(item) : null
  const read = useQuery({
    queryKey: [...ETHEREUM_RESALE_KEY, id ?? ''] as const,
    queryFn: () => cheapestCopy(id!),
    enabled: id != null,
    staleTime: 30_000
  })
  if (id == null) return null
  if (read.isError || read.data === undefined) return { wei: null, unknown: true }
  return { wei: parseManaWei(read.data), unknown: false }
}

/** The price a card or panel shows: the cheapest copy's, when one is on sale; its own otherwise ("Not for sale"). */
export const withResale = (own: CardPrice, resale: EthereumResale | null): CardPrice =>
  resale?.wei != null ? { kind: 'mana', mana: resale.wei, reasons: ['secondarySale'] } : own
