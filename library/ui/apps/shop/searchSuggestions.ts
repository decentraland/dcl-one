// The in-world search box's suggestions (DS searchbar-white, state=results-shop): the first items and collections that
// match what is typed, from one catalog suggest request, how many items match in all, and each collection's first item
// for its thumbnail. A suggested item is read again with its running creator sale, as the catalogue's rows are
// (fetchCatalogRowsByIdsWithSales): the suggest rows carry no sale price. An item is its id on its network: one contract and
// item id can name an item on Ethereum and another on Polygon, and the read by id answers both.

import { keepPreviousData, useQueries, useQuery, type QueryClient } from '@tanstack/react-query'
import { fetchCatalogRowsByIdsWithSales, fetchCollectionItems, fetchSuggestions } from '@shop/discovery/api'
import { catalogNetwork, type CatalogItem } from '@shop/discovery/lib/catalogItem'
import { shopReads } from '@shop-host'

/** As many as the design's panel lists: five items, three collections (no creators in-world). */
const SIZES = { items: 5, collections: 3, creators: 1 }

/** The suggestions for `query` (trimmed), read while `enabled`; the last answer stays while the next is read. */
export function useSearchSuggestions(query: string, enabled: boolean) {
  return useQuery({
    queryKey: ['shop', 'suggestions', query] as const,
    queryFn: ({ signal }) => fetchSuggestions(query, SIZES, shopReads(signal)),
    enabled: enabled && query !== '',
    staleTime: 60_000,
    placeholderData: keepPreviousData
  })
}

/** Each collection's first item, for its suggestion's thumbnail (the web Shop's suggestion reads the same four). */
export function useCollectionCovers(contracts: readonly string[]): (CatalogItem | null)[] {
  return useQueries({
    queries: contracts.map((contract) => ({
      queryKey: ['collection-preview', contract] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchCollectionItems(contract, { first: 4 }, shopReads(signal)),
      staleTime: 5 * 60_000
    })),
    combine: (results) => results.map((r) => r.data?.items[0] ?? null)
  })
}

/** Whether two rows are the same item: the same id on the same network. */
export const sameListing = (a: Pick<CatalogItem, 'id' | 'chainId' | 'network'>, b: Pick<CatalogItem, 'id' | 'chainId' | 'network'>): boolean =>
  a.id === b.id && catalogNetwork(a) === catalogNetwork(b)

/** A suggested item with its running sale: the row of the read on the suggestion's own network; the suggestion as it came
 *  if the read fails or has no such row. */
export async function suggestedItemWithSale(queryClient: QueryClient, item: CatalogItem): Promise<CatalogItem> {
  try {
    const rows = await queryClient.fetchQuery({
      queryKey: ['shop', 'suggested-item', item.id] as const,
      queryFn: ({ signal }) => fetchCatalogRowsByIdsWithSales([item.id], shopReads(signal)),
      staleTime: 30_000
    })
    return rows.find((row) => sameListing(row, item)) ?? item
  } catch {
    return item
  }
}
