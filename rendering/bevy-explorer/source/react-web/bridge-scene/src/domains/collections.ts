// Catalyst collections lambda: item DEFINITIONS (name / rarity / thumbnail / category / collection
// address) resolved by item urn, for wearables and emotes alike.
//   from: GET /lambdas/collections/wearables?wearableId=… and /lambdas/collections/emotes?emoteId=…
//         POST /content/entities/active (linked wearables, which the lambdas don't list)
import { getJson, signedBody } from '../http'
import { isLinked } from './urns'
import type { HideData } from '@explorer-core/engine/avatarHides'

export type ItemDef = {
  id: string
  name?: string
  rarity?: string
  thumbnail?: string
  collectionAddress?: string
  data?: HideData & { category?: string }
  /** Unchecked JSON: the item's names by language. */
  i18n?: unknown
}

export type ItemKind = 'wearables' | 'emotes'
const QUERY_KEY: Record<ItemKind, string> = { wearables: 'wearableId', emotes: 'emoteId' }

// An item's DEFINITION is stable enough within a session to cache, though NOT truly immutable: a
// creator can re-publish edits (new content entity) under the same urn. The cache is in-memory and
// session-lifetime, so at worst it serves stale metadata until a reload — acceptable for the HUD.
// Cache defs by ITEM urn (tokenId already stripped; every token of an item shares one entry) to serve
// repeat resolves — getWearables on reopen, equipOutfit, passport opens — from memory instead of
// re-hitting the catalyst. Mirrors bevy-ui-scene's catalystMetadataMap. Misses aren't cached (a
// transient failure or a not-yet-resolvable urn is retried next time).
const defByItemUrn: Record<ItemKind, Map<string, ItemDef>> = { wearables: new Map(), emotes: new Map() }

const CHUNK = 50 // bounds URL length

/** The catalyst's rendered thumbnail for an item urn (base or collectible, wearable or emote). */
export function thumbnailUrl(baseUrl: string, itemUrn: string): string {
  return `${baseUrl}/lambdas/collections/contents/${itemUrn}/thumbnail`
}

type ItemEntity = { pointers: string[]; metadata?: Partial<Pick<ItemDef, 'id' | 'name' | 'rarity' | 'data' | 'i18n'>> }

// By the urn as the caller spells it. Pointers are lower case; the entity's metadata has the item's own spelling.
async function fetchLinkedDefs(baseUrl: string, urns: string[]): Promise<Array<[urn: string, def: ItemDef]>> {
  if (urns.length === 0) return []
  const pointers = urns.map((u) => u.toLowerCase())
  const entities = (await signedBody<ItemEntity[]>(`${baseUrl}/content/entities/active`, 'POST', { pointers })) ?? []
  return urns.flatMap((urn, i): Array<[string, ItemDef]> => {
    const metadata = entities.find((e) => e.pointers.includes(pointers[i]))?.metadata
    if (metadata == null) return []
    const { id = urn, name, rarity, data, i18n } = metadata
    return [[urn, { id, name, rarity, data, i18n }]]
  })
}

/** Resolve item definitions by item urn, keyed by the urn as asked. The catalyst finds an item in any case and
 *  answers with its own spelling, so a definition's `id` can differ from its key in case. Cached hits skip
 *  the network; only misses are fetched, batched. An empty input costs nothing. */
export async function resolveDefsByUrn(kind: ItemKind, baseUrl: string, itemUrns: string[]): Promise<Map<string, ItemDef>> {
  return (await resolveDefsByUrnChecked(kind, baseUrl, itemUrns)).defs
}

/** `failed` tells an urn the catalyst couldn't be asked about from one it doesn't know. */
export async function resolveDefsByUrnChecked(
  kind: ItemKind,
  baseUrl: string,
  itemUrns: string[]
): Promise<{ defs: Map<string, ItemDef>; failed: Set<string> }> {
  const cache = defByItemUrn[kind]
  const out = new Map<string, ItemDef>()
  const failed = new Set<string>()
  const missing: string[] = []
  const linked: string[] = []
  for (const u of itemUrns) {
    const cached = cache.get(u)
    if (cached != null) out.set(u, cached)
    else (isLinked(u) ? linked : missing).push(u)
  }
  // Asked now and awaited below, so it runs beside the lambda's requests.
  const linkedDefs = fetchLinkedDefs(baseUrl, linked).catch((e: unknown) => {
    console.error('[collections] linked wearables resolve failed', e)
    for (const u of linked) failed.add(u)
    return []
  })
  for (let i = 0; i < missing.length; i += CHUNK) {
    const chunk = missing.slice(i, i + CHUNK)
    const qs = chunk.map((u) => `${QUERY_KEY[kind]}=${u}`).join('&')
    const data = await getJson<Partial<Record<ItemKind, ItemDef[]>>>(`${baseUrl}/lambdas/collections/${kind}?${qs}`).catch((e: unknown) => {
      // Loud on purpose: a swallowed chunk failure shrinks the resolved set, and downstream that
      // once meant silently undressing the avatar on the next equip (see resolveEquippedSet).
      console.error(`[collections] ${kind} resolve-by-urn chunk failed`, e)
      for (const u of chunk) failed.add(u)
      return undefined
    })
    const found = new Map((data?.[kind] ?? []).map((d) => [d.id.toLowerCase(), d]))
    for (const u of chunk) {
      const d = found.get(u.toLowerCase())
      if (d == null) continue
      cache.set(u, d)
      out.set(u, d)
    }
  }
  for (const [u, d] of await linkedDefs) {
    cache.set(u, d)
    out.set(u, d)
  }
  return { defs: out, failed }
}
