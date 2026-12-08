import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchEntitiesByPointers } from '@/data/lib/creators/catalyst'
import { useCollectionCuration } from './useCuration'
import type { Collection } from '@/data/lib/creators/collections'
import { ItemSyncStatus, getItemSyncStatus, mapEntitiesByItemId, type ItemSync } from '@/data/lib/creators/itemSync'
import type { Item } from '@/data/lib/creators/items'

export function itemEntitiesKey(collectionId: string | undefined, pointers: string[]) {
  return ['item-entities', collectionId, pointers] as const
}

export function useItemSyncs(
  address: string | undefined,
  collection: Collection | undefined,
  items: Item[]
): Map<string, ItemSync> {
  const collectionId = collection?.id
  const isPublished = !!collection?.isPublished
  const pointers = useMemo(
    () => (isPublished ? items.flatMap(item => (item.isPublished && item.urn ? [item.urn] : [])) : []),
    [isPublished, items]
  )

  const entitiesQuery = useQuery({
    queryKey: itemEntitiesKey(collectionId, pointers),
    queryFn: () => fetchEntitiesByPointers(pointers),
    enabled: pointers.length > 0,
    staleTime: 30_000
  })
  const curationQuery = useCollectionCuration(address, collection)

  const entities = entitiesQuery.data
  // During a Catalyst outage an approved item stays loading, not missing its entity.
  const entitiesLoaded = pointers.length === 0 || entitiesQuery.isSuccess
  const curationPending = curationQuery.data?.status === 'pending'
  // A failed request settles as "nothing pending", so edited rows say Modified rather than never resolving.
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
