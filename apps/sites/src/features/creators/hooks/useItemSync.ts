import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchEntitiesByPointers } from '@/data/lib/creators/catalyst'
import { useCollectionCuration } from './useCuration'
import type { Collection } from '@/data/lib/creators/collections'
import {
  ItemSyncStatus,
  buildApprovedItem,
  getItemSyncStatus,
  mapEntitiesByItemId,
  withoutUnsentFiles,
  type ItemSync
} from '@/data/lib/creators/itemSync'
import type { Item } from '@/data/lib/creators/items'

/** The deployed entities of a collection's items, shared with the approval flow so it plans from what the editor shows. */
export function itemEntitiesKey(collectionId: string | undefined, pointers: string[]) {
  return ['item-entities', collectionId, pointers] as const
}

/** The entities of the collection's items; only published items have anything deployed, so drafts cost no request. */
function useItemEntities(collection: Collection | undefined, items: Item[], enabled = true) {
  const isPublished = !!collection?.isPublished
  const pointers = useMemo(
    () => (isPublished ? items.flatMap(item => (item.isPublished && item.urn ? [item.urn] : [])) : []),
    [isPublished, items]
  )
  const query = useQuery({
    queryKey: itemEntitiesKey(collection?.id, pointers),
    queryFn: () => fetchEntitiesByPointers(pointers),
    enabled: enabled && pointers.length > 0,
    staleTime: 30_000
  })
  return { pointers, query }
}

/**
 * Each item's Catalyst sync status, as every view shows it: tags are left out, since a tag edit is live
 * without a review, and so are metrics the editor corrected (the approval's deploy plan still compares both). The
 * collection's pending curation turns "unsynced" into "under review".
 */
export function useItemSyncs(
  address: string | undefined,
  collection: Collection | undefined,
  items: Item[]
): Map<string, ItemSync> {
  const isPublished = !!collection?.isPublished
  const { pointers, query: entitiesQuery } = useItemEntities(collection, items)
  const curationQuery = useCollectionCuration(address, collection)

  const entities = entitiesQuery.data
  // Only a successful answer settles it: during a Catalyst outage an approved item reads as loading, not as missing
  // its entity (which would offer Deploy missing entities and Publish changes for nothing).
  const entitiesLoaded = pointers.length === 0 || entitiesQuery.isSuccess
  const curationPending = curationQuery.data?.status === 'pending'
  // A failed or skipped request settles too, read as "nothing pending": edited rows then say Modified where Under
  // review would be right, which beats never resolving. Publish changes stays hidden, since the page gates it on success.
  const curationLoaded = !isPublished || !address || curationQuery.isSuccess || curationQuery.isError
  const lookupFailed = pointers.length > 0 && entitiesQuery.isError

  return useMemo(() => {
    const byItemId = mapEntitiesByItemId(items, entities ?? [])
    const syncs = new Map<string, ItemSync>()
    for (const item of items) {
      const entity = byItemId.get(item.id)
      const status = getItemSyncStatus(item, entity, {
        isCurationPending: curationPending,
        curationLoaded,
        entitiesLoaded,
        ignoreTags: true,
        ignoreMetrics: true
      })
      if (entity) syncs.set(item.id, { status, entity })
      else if (lookupFailed && status === ItemSyncStatus.LOADING) syncs.set(item.id, { status, lookupFailed })
      else syncs.set(item.id, { status })
    }
    return syncs
  }, [items, entities, curationPending, curationLoaded, entitiesLoaded, lookupFailed])
}

/** Why an item has no files to show: its approved version is loading, was never approved, or couldn't be read. */
export type MissingFiles = 'loading' | 'none' | 'failed'

/**
 * The items as this viewer may open them: where it can't read an item's unsent files, the approved version stands in,
 * and `missing` says why an item has none, left with its text and thumbnail alone. `replaced` holds the ids of both.
 */
export function useVisibleItems(collection: Collection | undefined, items: Item[], readsUnsentFiles: boolean) {
  const replaces = !readsUnsentFiles && items.some(item => item.hasUnsentFiles)
  const { query } = useItemEntities(collection, items, replaces)
  const { data: entities, isError } = query
  return useMemo(() => {
    const missing = new Map<string, MissingFiles>()
    const replaced = new Set<string>()
    if (!replaces) return { items, missing, replaced }
    const byItemId = mapEntitiesByItemId(items, entities ?? [])
    const visible = items.map(item => {
      if (!item.hasUnsentFiles) return item
      replaced.add(item.id)
      const entity = byItemId.get(item.id)
      if (entity) return buildApprovedItem(item, entity)
      missing.set(item.id, entities ? 'none' : isError ? 'failed' : 'loading')
      return withoutUnsentFiles(item)
    })
    return { items: visible, missing, replaced }
  }, [items, replaces, entities, isError])
}
