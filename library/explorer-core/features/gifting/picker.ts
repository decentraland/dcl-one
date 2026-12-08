// Gift picker rules: a sent token stays pending while the catalog still lists it with its old `transferredAt`, and does not count towards copies.
// An item with no copies left is not listed; an equipped one is picked only with a spare copy. The gift sends the newest-transferred copy neither equipped nor pending.
// Only Polygon collection items (collections-v2) can be sent, gaslessly; others are refused with NOT_TRANSFERABLE.

import type { GiftableItem, GiftableToken } from '../../engine/protocol'
import type { PendingGift } from '../../hostContract'

export const GIFT_PAGE_SIZE = 16
export const NOT_TRANSFERABLE = "Cannot send this item as a gift because it's not a transferable NFT."
export const DEFAULT_INFO = 'Gifting an item cannot be undone.'

export interface GiftRow {
  item: GiftableItem
  amount: number
  equipped: boolean
  giftable: boolean
}

function worn(urn: string, equipped: ReadonlySet<string>): boolean {
  if (equipped.has(urn)) return true
  for (const e of equipped) if (e.startsWith(`${urn}:`)) return true
  return false
}

function isPending(token: GiftableToken, pending: readonly PendingGift[]): boolean {
  return pending.some((p) => p.urn === token.urn && token.transferredAt <= p.transferredAt)
}

export function giftRows(items: readonly GiftableItem[], equippedUrns: readonly string[], pending: readonly PendingGift[]): GiftRow[] {
  const equipped = new Set(equippedUrns)
  const rows: GiftRow[] = []
  for (const item of items) {
    const pendingCount = item.tokens.filter((t) => isPending(t, pending)).length
    const amount = item.amount - pendingCount
    if (amount <= 0) continue
    const isEquipped = worn(item.urn, equipped) || item.tokens.some((t) => worn(t.urn, equipped))
    rows.push({ item, amount, equipped: isEquipped, giftable: !isEquipped || amount > 1 })
  }
  return rows
}

export function bestToken(item: GiftableItem, equippedUrns: readonly string[], pending: readonly PendingGift[]): GiftableToken | null {
  const equipped = new Set(equippedUrns)
  let best: GiftableToken | null = null
  for (const t of item.tokens) {
    if (worn(t.urn, equipped) || isPending(t, pending)) continue
    if (best == null || t.transferredAt > best.transferredAt) best = t
  }
  return best
}

export function transferable(urn: string): boolean {
  const parts = urn.split(':')
  return parts.length === 7 && parts[0] === 'urn' && parts[1] === 'decentraland' && (parts[2] === 'matic' || parts[2] === 'amoy') && parts[3] === 'collections-v2'
}
