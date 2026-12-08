// The in-world Shop's NAMEs: a typed NAME is checked as the web NAMEs page checks it (length, banned list, then the registrar), plus its Credits price and resale NAMEs. A free NAME is only available with that price; without a credits quote the web page offers it for MANA alone, which it reads as taken. The registrar's answer is advisory: the purchase checks again.

import { queryOptions, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { pageCount } from './catalogueQuery'
import type { ChainId } from '@shop/model/chain'
import { creditsCeil, parseManaWei, type ManaWei } from '@shop/model/money'
import { fetchNameResales, nameOf, NAMES_PAGE_SIZE, quoteNameCredits } from '@shop/names/api'
import { readBannedNames } from '@shop-host'
import { landChainId } from '@shop-host'
import { rpcReader } from '@shop-host'
import { checkNameAvailability, NAME_CHECK_DEBOUNCE_MS, NAME_MAX_LENGTH, NAME_MIN_LENGTH, type NameAvailability } from '@shop/names/name'
import type { ShopNameStatus } from './ui'
import { shopClient } from '@shop-host'

export const nameQueries = {
  banned: () =>
    queryOptions({
      queryKey: ['shop', 'names', 'banned'] as const,
      queryFn: ({ signal }) => readBannedNames(signal).then((names) => new Set(names)),
      staleTime: 10 * 60_000
    }),
  price: () =>
    queryOptions({
      queryKey: ['shop', 'names', 'price'] as const,
      queryFn: async ({ signal }) => {
        const quote = await quoteNameCredits(shopClient(), signal)
        return 'quoted' in quote ? creditsCeil(quote.quoted) : null
      },
      staleTime: 60_000
    }),
  availability: (name: string, chainId: ChainId = landChainId()) =>
    queryOptions({
      queryKey: ['shop', 'names', 'availability', chainId, name.toLowerCase()] as const,
      queryFn: ({ signal }): Promise<NameAvailability> => checkNameAvailability(name, { signal, reader: rpcReader(chainId), chainId }),
      staleTime: 30_000
    })
}

export interface NameResale {
  name: string
  contract: string
  tokenId: string
  /** Its listing's price, in MANA wei. */
  priceWei: ManaWei | null
}

export const NAME_RESALES_KEY = ['shop', 'names', 'resales'] as const

export const nameResalesQuery = (page: number) =>
  queryOptions({
    queryKey: [...NAME_RESALES_KEY, page] as const,
    queryFn: async ({ signal }): Promise<{ items: NameResale[]; total: number }> => {
      const { results, total } = await fetchNameResales({ search: '', sort: 'recently_listed', onlyOnSale: true, minPrice: '', maxPrice: '', page: page + 1 }, { client: shopClient(), signal })
      const items = results.map((result) => ({
        name: nameOf(result),
        contract: result.nft.contractAddress.toLowerCase(),
        tokenId: result.nft.tokenId,
        priceWei: result.order != null ? parseManaWei(result.order.price) : null
      }))
      return { items, total }
    },
    staleTime: 30_000,
    // Keep the shown page while the next loads, unless it emptied (its NAMEs sold): then show loading cards, not an empty grid.
    placeholderData: (previous) => (previous != null && previous.items.length > 0 ? previous : undefined)
  })

export const resalePageCount = (total: number): number => pageCount(total, NAMES_PAGE_SIZE)

export function useNameResales(page: number, enabled: boolean) {
  return useQuery({ ...nameResalesQuery(page), enabled })
}

export interface NameCheck {
  status: ShopNameStatus
  price: number | null
  retry: () => void
}

export function useNameCheck(name: string, enabled: boolean): NameCheck {
  // The NAME the typing last rested on: only that one is checked.
  const [settled, setSettled] = useState(name)
  useEffect(() => {
    const t = setTimeout(() => setSettled(name), NAME_CHECK_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [name])
  const length = name.length
  const valid = length >= NAME_MIN_LENGTH && length <= NAME_MAX_LENGTH
  const banned = useQuery({ ...nameQueries.banned(), enabled })
  const isBanned = valid && banned.data?.has(name.toLowerCase()) === true
  // Until the banned list answers a NAME isn't offered; if it fails, the registrar alone decides.
  const listKnown = !banned.isPending
  const ask = enabled && valid && listKnown && !isBanned && settled === name
  const availability = useQuery({ ...nameQueries.availability(settled), enabled: ask })
  const price = useQuery({ ...nameQueries.price(), enabled })

  const status: ShopNameStatus =
    length === 0
      ? 'idle'
      : length < NAME_MIN_LENGTH
        ? 'short'
        : length > NAME_MAX_LENGTH
          ? 'tooLong'
          : isBanned
            ? 'banned'
            : !ask || availability.isPending || (availability.isError && availability.isFetching)
              ? 'checking'
              : availability.isError
                ? 'error'
                : availability.data !== 'available'
                  ? 'taken'
                  : price.isPending || (price.data == null && price.isFetching)
                    ? 'checking'
                    : price.data == null
                      ? 'error'
                      : 'available'
  // TRY AGAIN asks again for what failed: the registrar, or the price.
  const retry = (): void => void (availability.isError ? availability.refetch() : price.refetch())
  return { status, price: price.data ?? null, retry }
}
