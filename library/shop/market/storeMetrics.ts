// from: shop@94584a5c:app/src/lib/storeMetrics.ts
import { weiOf, type SaleRow } from './sales'
import type { StoreCollection } from './storeStats'

const DAY_MS = 86_400_000

export type Delta = { current: number; previous: number; pct: number | null }

export function deltaOf(current: number, previous: number): Delta {
  return { current, previous, pct: previous === 0 ? null : ((current - previous) / previous) * 100 }
}

export function deltaOfWei(current: bigint, previous: bigint): Delta {
  const pct = previous === 0n ? null : Number(((current - previous) * 10_000n) / previous) / 100
  return { current: Number(current), previous: Number(previous), pct }
}

export type Collectors = {
  total: number
  repeat: number
  repeatPct: number
  top: { address: string; bought: number }[]
  topSharePct: number
}

export function collectorsOf(allRows: SaleRow[], topN = 3): Collectors {
  const rows = allRows.filter(isFirstSale)
  const byBuyer = new Map<string, number>()
  for (const row of rows) {
    const buyer = row.buyer.toLowerCase()
    byBuyer.set(buyer, (byBuyer.get(buyer) ?? 0) + 1)
  }
  const counts = [...byBuyer.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const repeat = counts.filter(([, bought]) => bought > 1).length
  return {
    total: counts.length,
    repeat,
    repeatPct: counts.length === 0 ? 0 : (repeat / counts.length) * 100,
    topSharePct: rows.length === 0 ? 0 : ((counts[0]?.[1] ?? 0) / rows.length) * 100,
    top: counts.slice(0, topN).map(([address, bought]) => ({ address, bought }))
  }
}

export type Buyer = {
  address: string
  bought: number
  items: number
  collections: number
  spentWei: bigint
  lastAt: number
}

function isFirstSale(row: SaleRow): boolean {
  return row.type === 'mint' && row.itemId != null
}

export function topBuyers(allRows: SaleRow[], limit?: number): Buyer[] {
  const rows = allRows.filter(isFirstSale)
  const byBuyer = new Map<
    string,
    { bought: number; items: Set<string>; collections: Set<string>; spentWei: bigint; lastAt: number }
  >()
  for (const row of rows) {
    const address = row.buyer.toLowerCase()
    const contract = row.contractAddress.toLowerCase()
    const entry = byBuyer.get(address) ?? {
      bought: 0,
      items: new Set<string>(),
      collections: new Set<string>(),
      spentWei: 0n,
      lastAt: 0
    }
    entry.bought += 1
    entry.items.add(`${contract}-${row.itemId}`)
    entry.collections.add(contract)
    entry.spentWei += weiOf(row.price)
    if (row.timestamp > entry.lastAt) entry.lastAt = row.timestamp
    byBuyer.set(address, entry)
  }
  return [...byBuyer.entries()]
    .map(([address, e]) => ({
      address,
      bought: e.bought,
      items: e.items.size,
      collections: e.collections.size,
      spentWei: e.spentWei,
      lastAt: e.lastAt
    }))
    .sort((a, b) => (b.spentWei > a.spentWei ? 1 : b.spentWei < a.spentWei ? -1 : b.bought - a.bought))
    .slice(0, limit)
}

export function daysSinceLastSale(rows: SaleRow[], now: number): number | null {
  if (rows.length === 0) return null
  const last = rows.reduce((max, row) => (row.timestamp > max ? row.timestamp : max), 0)
  return Math.max(0, Math.floor((now - last) / DAY_MS))
}

export type BestSeller = {
  key: string
  contractAddress: string
  itemId: string
  name: string
  thumbnail: string
  rarity: string
  collectionName: string
  sold: number
  earnedWei: bigint
}

export function bestSellers(collections: StoreCollection[], limit = 5): BestSeller[] {
  return collections
    .flatMap(collection =>
      collection.items
        .filter(item => item.sold > 0)
        .map(item => ({
          key: item.key,
          contractAddress: collection.contractAddress,
          itemId: item.itemId,
          name: item.name,
          thumbnail: item.thumbnail,
          rarity: item.rarity,
          collectionName: collection.name,
          sold: item.sold,
          earnedWei: item.earnedWei
        }))
    )
    .sort(
      (a, b) =>
        b.sold - a.sold ||
        (b.earnedWei > a.earnedWei ? 1 : b.earnedWei < a.earnedWei ? -1 : 0) ||
        a.name.localeCompare(b.name)
    )
    .slice(0, limit)
}
