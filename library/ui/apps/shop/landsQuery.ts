
import { keepPreviousData, queryOptions, useQuery } from '@tanstack/react-query'
import { DEFAULT_LAND_FILTERS, fetchLandNfts, LAND_PAGE_SIZE, landData } from '@shop/land/api'
import { parseManaWei, type ManaWei } from '@shop/model/money'
import { shopClient } from '@shop-host'
import { nodeMapImage } from '../../../web-core/thumbnail'

export interface ShopLand {
  contract: string
  tokenId: string
  name: string
  image: string | null
  owner: string
  /** Its open order's price, in MANA wei. */
  priceWei: ManaWei | null
  network: 'ethereum' | 'polygon'
}

export const LANDS_KEY = ['shop', 'lands'] as const

const landQueries = {
  page: (page: number) =>
    queryOptions({
      queryKey: [...LANDS_KEY, page] as const,
      queryFn: async ({ signal }): Promise<{ lands: ShopLand[]; total: number }> => {
        const { results, total } = await fetchLandNfts(
          { ...DEFAULT_LAND_FILTERS, page: page + 1 },
          { client: shopClient(), signal }
        )
        const lands = results.flatMap((r): ShopLand[] => {
          const d = landData(r)
          if (d.kind !== 'parcel' && d.kind !== 'estate') return []
          return [
            {
              contract: r.nft.contractAddress.toLowerCase(),
              tokenId: r.nft.tokenId,
              name: d.kind === 'parcel' ? `Parcel ${d.x},${d.y}` : r.nft.name.trim() || estateBySize(d.size),
              // Through the serving node's map mirror where it has one, as the web Shop's LAND cards draw it.
              image: nodeMapImage(r.nft.image) ?? null,
              owner: r.nft.owner,
              priceWei: r.order?.status === 'open' ? parseManaWei(r.order.price) : null,
              network: r.nft.network === 'MATIC' ? 'polygon' : 'ethereum'
            }
          ]
        })
        return { lands, total }
      },
      staleTime: 60_000
    })
}

const estateBySize = (size: number): string => (size >= 1 ? `Estate (${size} ${size === 1 ? 'parcel' : 'parcels'})` : 'Estate')

export const landPageCount = (total: number): number =>
  Math.max(1, Math.ceil(total / LAND_PAGE_SIZE))

export function useLands(page: number, enabled: boolean) {
  return useQuery({ ...landQueries.page(page), enabled, placeholderData: keepPreviousData })
}
