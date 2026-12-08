// from: shop@94584a5c:app/src/lib/storeStats.ts
import type { CollectionSaleState, PublishableItem } from './collections'
import { weiOf, type SaleRow, type SalesSummary } from './sales'
export type StoreCatalogueItem = PublishableItem

export type StoreItem = {
  key: string
  itemId: string
  name: string
  thumbnail: string
  rarity: string
  left: number
  minted: number
  sold: number
  earnedWei: bigint
  lifetimeSold: number | null
  priceCredits: number | null
  manaWei: string | null
  createdAt: number | null
  state: 'discounted' | 'classic' | 'unlisted' | 'soldout' | 'unknown'
}

export type StoreCollection = {
  contractAddress: string
  collectionId: string
  name: string
  items: StoreItem[]
  listed: number
  classic: number
  soldOut: number
  sold: number
  earningsWei: bigint
  earningsUsd: number | null
  createdAt: number | null
  trend: number[]
  claimed: number
  runTotal: number
  exhausted: boolean
}

export type StoreStats = {
  collections: StoreCollection[]
  sold: number
  mints: number
  resales: number
  earningsWei: bigint
  earningsUsd: number | null
  unpricedSales: number
  partial: boolean
  breakdownPartial: boolean
  fetched: number
  unattributed: number
  unknownCollections: number
  royalties: { resales: number; volumeWei: bigint; paidWei: bigint | null } | null
  trendDays: number
  listed: number
  neverListed: number
  classic: number
  soldOut: number
}

const DAY_MS = 86_400_000

export const TREND_POINTS = 14

export function bucketSales(rows: SaleRow[], days: number, now: number): number[] {
  const buckets: number[] = new Array<number>(TREND_POINTS).fill(0)
  const from = now - days * DAY_MS
  const span = (days * DAY_MS) / TREND_POINTS
  for (const row of rows) {
    // Measured forward from the start of the window, which is the bound the feed was asked for and is
    // inclusive: a sale landing on it belongs to the first point, not off the chart.
    if (row.timestamp < from || row.timestamp > now) continue
    const at = Math.min(TREND_POINTS - 1, Math.floor((row.timestamp - from) / span))
    buckets[at] = (buckets[at] ?? 0) + 1
  }
  return buckets
}

export function buildStoreStats({
  rows,
  total,
  truncated,
  mints,
  summary,
  catalogue,
  saleState,
  unreadable,
  days,
  now
}: {
  rows: SaleRow[]
  total: number
  truncated: boolean
  mints: number
  summary?: SalesSummary | null
  catalogue: StoreCatalogueItem[]
  saleState: Record<string, CollectionSaleState>
  unreadable?: Set<string>
  days: number | null
  now: number
}): StoreStats {
  const soldByItem = new Map<string, number>()
  const earnedByItem = new Map<string, bigint>()
  const rowsByCollection = new Map<string, SaleRow[]>()
  for (const row of rows) {
    // Only first sales are counted against an item, because that is what these figures measure: how much
    // of a run has gone. A resale moves a copy that was already sold — and `seller` on one only means this
    // account sold that token, which for a creator is as often somebody else's item as their own. Verified
    // on a production store: all 34 of its resales were tokens from collections it did not create.
    //
    // A row with no item cannot be attributed to one either, and a resale frequently has none: the order
    // was on a token, not on an item.
    if (row.type !== 'mint' || row.itemId == null) continue
    const ca = row.contractAddress.toLowerCase()
    const key = `${ca}-${row.itemId}`
    soldByItem.set(key, (soldByItem.get(key) ?? 0) + 1)
    earnedByItem.set(key, (earnedByItem.get(key) ?? 0n) + weiOf(row.price))
    const list = rowsByCollection.get(ca) ?? []
    list.push(row)
    rowsByCollection.set(ca, list)
  }

  const oldest = rows.reduce((min, row) => (row.timestamp < min ? row.timestamp : min), now)
  const covered = Math.max(1, Math.ceil((now - oldest) / DAY_MS))
  const trendDays = days != null && !truncated ? days : Math.max(days == null ? TREND_POINTS : 1, covered)

  const lifetimeByItem = new Map(
    (summary?.byItem ?? []).map(row => [`${row.contractAddress.toLowerCase()}-${row.itemId}`, row.soldLifetime])
  )
  const summaryByCollection = new Map(
    (summary?.byCollection ?? []).map(row => [row.contractAddress.toLowerCase(), row])
  )

  const byAddress = new Map<string, StoreCollection>()
  // Rows that found an item to belong to. Counted here rather than from the collections afterwards, whose
  // totals are overwritten with the server's exact ones below.
  let attributedRows = 0
  let listed = 0
  let classic = 0
  let soldOut = 0
  let neverListed = 0

  for (const item of catalogue) {
    const ca = item.contractAddress.toLowerCase()
    const sale = saleState[`${item.contractAddress}-${item.blockchainItemId}`]
    const state: StoreItem['state'] =
      item.remainingSupply <= 0
        ? 'soldout'
        : unreadable?.has(ca)
          ? 'unknown'
          : !sale?.isOnSale
            ? 'unlisted'
            : sale.manaWei
              ? 'classic'
              : 'discounted'

    if (state === 'soldout') soldOut += 1
    else if (state === 'unlisted') neverListed += 1
    else if (state === 'classic') classic += 1
    else if (state === 'discounted') listed += 1

    const entry = byAddress.get(ca) ?? {
      contractAddress: ca,
      collectionId: item.collectionId,
      name: item.collectionName,
      items: [],
      listed: 0,
      classic: 0,
      soldOut: 0,
      sold: 0,
      earningsWei: 0n,
      earningsUsd: null,
      createdAt: null,
      trend: [],
      claimed: 0,
      runTotal: 0,
      exhausted: false
    }
    const sold = soldByItem.get(`${ca}-${item.blockchainItemId}`) ?? 0
    entry.items.push({
      key: `${ca}-${item.blockchainItemId}`,
      itemId: item.blockchainItemId,
      name: item.name,
      thumbnail: item.thumbnail,
      rarity: item.rarity,
      left: item.remainingSupply,
      minted: item.totalSupply,
      sold,
      earnedWei: earnedByItem.get(`${ca}-${item.blockchainItemId}`) ?? 0n,
      lifetimeSold: lifetimeByItem.get(`${ca}-${item.blockchainItemId}`) ?? null,
      priceCredits: sale?.priceCredits ?? null,
      manaWei: sale?.manaWei ?? null,
      createdAt: item.createdAt ?? null,
      state
    })
    entry.sold += sold
    entry.claimed += item.totalSupply
    entry.runTotal += item.totalSupply + item.remainingSupply
    attributedRows += sold
    if (item.createdAt && (entry.createdAt == null || item.createdAt > entry.createdAt)) {
      entry.createdAt = item.createdAt
    }
    if (state === 'soldout') entry.soldOut += 1
    else if (state === 'classic') entry.classic += 1
    else if (state === 'discounted') entry.listed += 1
    byAddress.set(ca, entry)
  }

  for (const [ca, entry] of byAddress) {
    const own = rowsByCollection.get(ca) ?? []
    const fromSummary = summaryByCollection.get(ca)
    entry.earningsWei = fromSummary
      ? weiOf(fromSummary.earnedWei)
      : own.reduce((sum, row) => sum + weiOf(row.price), 0n)
    entry.earningsUsd = fromSummary?.earnedUsd != null ? Number(fromSummary.earnedUsd) : null
    if (fromSummary) entry.sold = fromSummary.sold
    entry.trend = bucketSales(own, trendDays, now)
    entry.exhausted = entry.items.length > 0 && entry.soldOut === entry.items.length
    entry.items.sort((a, b) => b.sold - a.sold || a.name.localeCompare(b.name))
  }

  const attributedSold = [...byAddress.values()].reduce((n, entry) => n + entry.sold, 0)

  return {
    collections: [...byAddress.values()].sort((a, b) => b.sold - a.sold || a.name.localeCompare(b.name)),
    sold: summary?.total ?? total,
    mints: summary?.mints ?? mints,
    resales: summary ? summary.resales : total - mints,
    earningsWei: summary ? weiOf(summary.earnedWei) : rows.reduce((sum, row) => sum + weiOf(row.price), 0n),
    earningsUsd: summary?.earnedUsd != null ? Number(summary.earnedUsd) : null,
    unpricedSales: summary?.unpricedSales ?? 0,
    partial: summary ? false : truncated,
    breakdownPartial: truncated,
    fetched: rows.length,
    unattributed: summary ? summary.total - attributedSold : rows.length - attributedRows,
    trendDays,
    unknownCollections: [...byAddress.keys()].filter(ca => unreadable?.has(ca)).length,
    royalties: summary ? {
      resales: summary.royalties.resales,
      volumeWei: weiOf(summary.royalties.volumeWei),
      paidWei: summary.royalties.royaltiesWei == null ? null : weiOf(summary.royalties.royaltiesWei)
    } : null,
    listed,
    neverListed,
    classic,
    soldOut
  }
}
