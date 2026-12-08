// Public marketplace catalog client. Buying is a wallet transaction, so purchases finish on the web marketplace.

import { ownShopItemUrl, serviceUrl, siteUrl } from '@hud-host'
import { withUtm } from '../../lib/utm'

const CATALOG_API = `${serviceUrl('marketplaceApi')}/v1/catalog`
const MARKETPLACE = siteUrl('/marketplace')
export const SHOP_PAGE_SIZE = 24

export type ShopCategory = 'wearable' | 'emote'
export type ShopSort = 'recently_listed' | 'recently_sold' | 'cheapest' | 'most_expensive'

export interface ShopItem {
  id: string
  name: string
  thumbnail: string
  rarity: string
  category: string
  url: string
  isOnSale: boolean
  price: string
  minListingPrice?: string | null
  available?: number
}

export async function fetchShop(
  q: { category: ShopCategory; sortBy: ShopSort; search: string; skip: number },
  signal?: AbortSignal
): Promise<{ items: ShopItem[]; total: number }> {
  const params = new URLSearchParams({ first: String(SHOP_PAGE_SIZE), skip: String(q.skip), category: q.category, sortBy: q.sortBy, isOnSale: 'true' })
  if (q.search.trim() !== '') params.set('search', q.search.trim())
  const res = await fetch(`${CATALOG_API}?${params}`, { signal })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`Marketplace returned ${res.status}`)
  }
  const body = (await res.json()) as { data?: ShopItem[]; total?: number }
  if (!Array.isArray(body.data)) throw new Error('Marketplace returned an unexpected response')
  return { items: body.data, total: body.total ?? body.data.length }
}

/** A /v3/catalog/items entry: the /v1/catalog shape plus urn, wearable category and Credits price. */
export interface CreationItem extends ShopItem {
  urn: string
  priceCredits?: number
  data?: { wearable?: { category?: string } }
}

export interface Creations {
  wearables: CreationItem[]
  emotes: CreationItem[]
}

const CREATIONS_API = `${serviceUrl('marketplaceApi')}/v3/catalog/items`
/** unity-explorer's passport asks for the first 100 of each category and stops there. */
const CREATIONS_PER_CATEGORY = 100

async function fetchCreationsOf(creator: string, category: ShopCategory, signal?: AbortSignal): Promise<CreationItem[]> {
  const params = new URLSearchParams({ category, creator, includeSocialEmotes: 'false', first: String(CREATIONS_PER_CATEGORY) })
  const res = await fetch(`${CREATIONS_API}?${params}`, { signal })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`Marketplace returned ${res.status}`)
  }
  const body = (await res.json()) as { data?: CreationItem[] }
  if (!Array.isArray(body.data)) throw new Error('Marketplace returned an unexpected response')
  return body.data
}

export async function fetchCreations(creator: string, signal?: AbortSignal): Promise<Creations> {
  const address = creator.toLowerCase()
  const [wearables, emotes] = await Promise.all([fetchCreationsOf(address, 'wearable', signal), fetchCreationsOf(address, 'emote', signal)])
  return { wearables, emotes }
}

export function formatMana(wei: string): string {
  const mana = Number(BigInt(wei) / 10n ** 16n) / 100
  return String(mana)
}

export function shopItemPrice(item: ShopItem): string {
  const wei = item.isOnSale ? item.price : item.minListingPrice
  if (wei == null) return 'Not for sale'
  return wei === '0' ? 'Free' : `${formatMana(wei)} MANA`
}

export function marketplaceUrl(item: ShopItem): string {
  // The deployment's own Shop page when it has one, else the marketplace path.
  const match = /^\/contracts\/([^/]+)\/items\/([^/?#]+)/.exec(item.url)
  const own = match ? ownShopItemUrl(match[1], match[2]) : null
  return withUtm(own ?? `${MARKETPLACE}${item.url}`)
}
