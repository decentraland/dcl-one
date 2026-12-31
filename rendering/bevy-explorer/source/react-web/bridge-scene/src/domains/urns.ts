// Item urn helpers shared by the wearables / emotes / marketplace domains.
//   urn:decentraland:off-chain:base-avatars:<name>                  base wearable
//   urn:decentraland:off-chain:base-emotes:<name>                   base emote
//   urn:decentraland:ethereum:collections-v1:<collection>:<slug>    legacy collectible (item form)
//   urn:decentraland:matic:collections-v2:<contract>:<itemId>       collectible (item form)
//   …:<tokenId>                                                     owned / deployed token form
//   urn:decentraland:matic:collections-thirdparty:<provider>:<collection>:<item>   linked wearable (item form)
//   …:<chain>:<contract>:<tokenId>                                  linked wearable, worn through an NFT

// Segments of an item urn, by collection type; the ones after them name the token.
const ITEM_SEGMENTS: Readonly<Record<string, number | undefined>> = {
  'collections-v1': 6,
  'collections-v2': 6,
  'collections-thirdparty': 7
}

// A deployed/owned urn may carry its token after the item (one segment, or three for a linked wearable);
// the item form drops it, else a by-urn resolve (which needs the bare item urn) misses the item and its
// category slot renders empty. Base urns pass through.
export function itemUrn(urn: string): string {
  const parts = urn.split(':')
  const segments = ITEM_SEGMENTS[parts[3]]
  return segments != null && parts.length > segments ? parts.slice(0, segments).join(':') : urn
}

/** A linked wearable: an item of a third-party collection, worn through an NFT the player owns. */
export function isLinked(urn: string): boolean {
  return urn.split(':')[3] === 'collections-thirdparty'
}

// Collection items must be referenced in the DEPLOYED profile by their full token URN
// (…:{contract}:{itemId}:{tokenId}); the catalyst rejects the bare item URN with
// "should be an item, not an asset. The URN must include the tokenId.". The owned catalog's
// individualData carries the owned tokenId per item, so domains map item-urn → token-urn from it
// and send the token form on equip. Base (off-chain) items have no tokenId and pass through unchanged.
export function tokenUrnOf(el: { urn: string; individualData?: Array<{ id?: string; tokenId?: string }> }): string {
  const d = el.individualData?.[0]
  if (d?.id != null && d.id.startsWith(`${el.urn}:`)) return d.id
  if (d?.tokenId != null && d.tokenId !== '') return `${el.urn}:${d.tokenId}`
  return el.urn
}

// A Polygon collectible's token id holds the item id in its top 40 bits and the copy's issue number in the
// rest (the collections-v2 contract's encodeTokenId), so the issue number is its low 216 bits.
const ISSUE_MASK = (1n << 216n) - 1n

/** When the player's oldest and newest copy of an item came to them (each copy's `transferredAt`, in seconds); a copy
 *  with none, or not a positive number, says nothing. */
export function acquired(el: { individualData?: Array<{ transferredAt?: unknown }> }): { firstAcquiredAt?: number; lastAcquiredAt?: number } {
  const times = (el.individualData ?? []).map((copy) => Number(copy.transferredAt)).filter((t) => Number.isFinite(t) && t > 0)
  return times.length === 0 ? {} : { firstAcquiredAt: Math.min(...times), lastAcquiredAt: Math.max(...times) }
}

/** What the owned catalog says about the player's copies of an item: how many, and the issue number of the
 *  lowest-numbered one when it is a Polygon collectible. A missing or unreadable count or token is left out. */
export function ownedCopies(el: {
  urn: string
  amount?: unknown
  individualData?: Array<{ tokenId?: string }>
}): { amount?: number; minted?: number } {
  const out: { amount?: number; minted?: number } = {}
  if (typeof el.amount === 'number' && Number.isSafeInteger(el.amount) && el.amount > 0) out.amount = el.amount
  if (el.urn.split(':')[3] !== 'collections-v2') return out
  let lowest: bigint | undefined
  for (const copy of el.individualData ?? []) {
    if (copy.tokenId == null || !/^\d{1,78}$/.test(copy.tokenId)) continue
    const issued = BigInt(copy.tokenId) & ISSUE_MASK
    if (issued > 0n && (lowest == null || issued < lowest)) lowest = issued
  }
  if (lowest != null && lowest <= BigInt(Number.MAX_SAFE_INTEGER)) out.minted = Number(lowest)
  return out
}
