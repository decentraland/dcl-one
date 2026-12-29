// Marketplace: shop deep links for on-chain collectibles (wearables and emotes alike).
//   from: marketplace-api GET /v1/items?id=<contract>-<slug> (legacy collections-v1 item ids).
import { getJson, serviceBase } from '../http'
import type { Ctx } from '../bridge'

// The shop link is /shop/item/<contract>/<numeric item id>. A collections-v2 (matic) urn already
// ends in that item id, so it's built for free. Legacy collections-v1 (ethereum) items are
// slug-identified instead (…:mf_sammichgamer:mf_animehair) and the catalyst never carries their
// numeric id, so those are looked up in the marketplace items API — the same API bevy-ui-scene
// uses for item data (see its promise-utils fetchWearable). Its `id` is `<contract>-<last urn
// segment>` for BOTH versions, and repeated `id=` params batch, so one request resolves every
// legacy item at once.
const SHOP_ITEM_BASE = 'https://decentraland.org/shop/item'

// Resolved links are cached for the session: an item's contract + item id are immutable on-chain.
const shopUrlByItemUrn = new Map<string, string>()

// The contract: from the resolved definition, or straight out of a collections-v2 urn (which
// embeds it) when the definition is missing.
function contractOf(itemUrn: string, collectionAddress?: string): string | undefined {
  if (collectionAddress != null && collectionAddress.startsWith('0x')) return collectionAddress
  const parts = itemUrn.split(':')
  return parts[4] != null && parts[4].startsWith('0x') ? parts[4] : undefined
}

type MarketplaceItem = { urn?: string; itemId?: string; contractAddress?: string }

/** Shop links for the given items, keyed by item urn. Items with no on-chain listing (base /
 *  off-chain wearables and emotes, or a lookup failure) are simply absent from the map — callers
 *  render no SHOP action for those rather than a dead link. */
export async function resolveShopUrls(items: Array<{ urn: string; collectionAddress?: string }>): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const pendingIds: string[] = []
  for (const { urn, collectionAddress } of items) {
    const cached = shopUrlByItemUrn.get(urn)
    if (cached != null) {
      out.set(urn, cached)
      continue
    }
    const contract = contractOf(urn, collectionAddress)
    const last = urn.split(':').pop()
    if (contract == null || last == null || last === '') continue
    if (/^\d+$/.test(last)) {
      const url = `${SHOP_ITEM_BASE}/${encodeURIComponent(contract)}/${last}`
      shopUrlByItemUrn.set(urn, url)
      out.set(urn, url)
      continue
    }
    pendingIds.push(`${contract}-${last}`)
  }
  const CHUNK = 25 // bounds URL length, like the catalyst resolves in ./collections
  for (let i = 0; i < pendingIds.length; i += CHUNK) {
    const qs = pendingIds.slice(i, i + CHUNK).map((id) => `id=${encodeURIComponent(id)}`).join('&')
    const data = await serviceBase('marketplaceApi')
      .then(async (api) => await getJson<{ data?: MarketplaceItem[] }>(`${api}/v1/items?${qs}`))
      .catch((e: unknown) => {
        // Non-fatal: those items just show no SHOP button (and aren't cached, so a later open retries).
        console.error('[marketplace] item-id lookup failed', e)
        return undefined
      })
    for (const it of data?.data ?? []) {
      if (it.urn == null || it.contractAddress == null || it.itemId == null) continue
      const url = `${SHOP_ITEM_BASE}/${encodeURIComponent(it.contractAddress)}/${encodeURIComponent(it.itemId)}`
      shopUrlByItemUrn.set(it.urn, url)
      out.set(it.urn, url)
    }
  }
  return out
}

// An item's creator, for the Backpack's info card: the shop's catalogue item by urn (`creator`, the address that
// published its collection). Kept for the session: a published item's creator does not change. A failed lookup is
// not kept, so the next selection asks again.
const creatorByItemUrn = new Map<string, string | null>()

async function itemCreator(urn: string): Promise<string | null> {
  const known = creatorByItemUrn.get(urn)
  if (known !== undefined) return known
  const parts = urn.split(':')
  if (parts[3] !== 'collections-v1' && parts[3] !== 'collections-v2') {
    creatorByItemUrn.set(urn, null)
    return null
  }
  const data = await serviceBase('marketplaceApi')
    .then(async (api) => await getJson<{ data?: Array<{ urn?: string; creator?: string }> }>(`${api}/v1/items?urn=${encodeURIComponent(urn)}&first=1`))
    .catch((e: unknown) => {
      console.error('[marketplace] item creator lookup failed', e)
      return undefined
    })
  if (data == null) return null
  const creator = data.data?.find((it) => it.urn === urn)?.creator
  const found = typeof creator === 'string' && /^0x[0-9a-fA-F]{40}$/.test(creator) ? creator.toLowerCase() : null
  creatorByItemUrn.set(urn, found)
  return found
}

export function registerItemCreators(ctx: Ctx): void {
  ctx.on('getItemCreator', (msg) => {
    void itemCreator(msg.urn).then((creator) => ctx.send({ kind: 'itemCreator', urn: msg.urn, creator }))
  })
}
