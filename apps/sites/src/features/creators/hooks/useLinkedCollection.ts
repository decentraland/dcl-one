import { privateKey } from '@/data/lib/creators/queryKeys'
import { useCallback, useMemo } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import {
  fetchAllLinkedCollectionItems,
  fetchItemCurations,
  fetchLinkedCollectionItems,
  fetchThirdParty,
  type LinkedItemsPage
} from '@/data/lib/creators/builder'
import type { Collection } from '@/data/lib/creators/collections'
import type { Item } from '@/data/lib/creators/items'
import {
  LinkedItemFilter,
  hasLinkedWork,
  isLinkedDraft,
  linkedItemFilterToQuery,
  type ItemCuration
} from '@/data/lib/creators/linkedItemStatus'
import { getThirdPartyId } from '@/data/lib/creators/thirdParty'

/**
 * The drafts of a linked collection (never submitted, or rejected). Builder-server does not filter by absence, so every item and curation is filtered here.
 */
async function fetchDraftLinkedItems(address: string, collectionId: string): Promise<Item[]> {
  const [items, curations] = await Promise.all([
    fetchAllLinkedCollectionItems(address, collectionId),
    fetchItemCurations(address, collectionId)
  ])
  return items.filter(item => isLinkedDraft(curations.get(item.id)))
}

export function useFetchLinkedItems(address: string, collectionId: string) {
  return useCallback(
    (filter?: LinkedItemFilter): Promise<Item[]> =>
      filter === LinkedItemFilter.DRAFT
        ? fetchDraftLinkedItems(address, collectionId)
        : fetchAllLinkedCollectionItems(address, collectionId, filter ? linkedItemFilterToQuery(filter) : {}),
    [address, collectionId]
  )
}

export const LINKED_ITEMS_PAGE_SIZE = 50

export function itemCurationsKey(address: string | undefined, collectionId: string | undefined) {
  return privateKey(address, 'item-curations', collectionId)
}

export function useItemCurations(address: string | undefined, collection: Collection | undefined, items?: Item[]) {
  const itemIds = useMemo(() => items?.map(item => item.id), [items])
  return useQuery({
    queryKey: [...itemCurationsKey(address, collection?.id), itemIds],
    queryFn: () => fetchItemCurations(address!, collection!.id, itemIds),
    enabled: !!address && !!collection && (!items || items.length > 0),
    placeholderData: keepPreviousData,
    staleTime: 30_000
  })
}

export function thirdPartyKey(address: string | undefined, thirdPartyId: string | undefined) {
  return privateKey(address, 'third-party', thirdPartyId)
}

export function useThirdParty(address: string | undefined, collection: Collection | undefined) {
  const thirdPartyId = collection ? getThirdPartyId(collection) : undefined
  return useQuery({
    queryKey: thirdPartyKey(address, thirdPartyId),
    queryFn: () => fetchThirdParty(address!, thirdPartyId!),
    enabled: !!address && !!thirdPartyId,
    staleTime: 5 * 60_000,
    retry: false
  })
}

export function thirdPartySlotsKey(address: string | undefined, thirdPartyId: string | undefined) {
  return privateKey(address, 'third-party-slots', thirdPartyId)
}

export function linkedItemsKey(address: string | undefined, collectionId: string | undefined) {
  return privateKey(address, 'linked-items', collectionId)
}

export function useLinkedCollectionItems(
  address: string | undefined,
  collection: Collection | undefined,
  page: number,
  filter: LinkedItemFilter,
  limit = LINKED_ITEMS_PAGE_SIZE
) {
  const isDraft = filter === LinkedItemFilter.DRAFT
  const pageQuery = useQuery<LinkedItemsPage>({
    queryKey: [...linkedItemsKey(address, collection?.id), page, filter, limit],
    queryFn: () => fetchLinkedCollectionItems(address!, collection!.id, page, limit, linkedItemFilterToQuery(filter)),
    enabled: !!address && !!collection && !isDraft,
    placeholderData: keepPreviousData,
    staleTime: 30_000
  })
  const draftsQuery = useQuery<Item[], Error, LinkedItemsPage>({
    queryKey: [...linkedItemsKey(address, collection?.id), LinkedItemFilter.DRAFT],
    queryFn: () => fetchDraftLinkedItems(address!, collection!.id),
    enabled: !!address && !!collection && isDraft,
    select: drafts => ({
      results: drafts.slice((page - 1) * limit, page * limit),
      total: drafts.length,
      page,
      pages: Math.ceil(drafts.length / limit),
      limit
    }),
    staleTime: 30_000
  })
  return isDraft ? draftsQuery : pageQuery
}

const NO_IDS: string[] = []

function useLinkedItemCount(address: string | undefined, collection: Collection | undefined, filter: LinkedItemFilter) {
  return useQuery({
    queryKey: [...linkedItemsKey(address, collection?.id), 'count', filter],
    queryFn: async () =>
      (await fetchLinkedCollectionItems(address!, collection!.id, 1, 1, linkedItemFilterToQuery(filter))).total,
    enabled: !!address && !!collection,
    staleTime: 30_000
  })
}

export function useHasLinkedWork(
  address: string | undefined,
  collection: Collection | undefined,
  curations: Map<string, ItemCuration> | undefined
): boolean | undefined {
  const unsynced = useLinkedItemCount(address, collection, LinkedItemFilter.READY_TO_PUSH)
  const missingCount = useLinkedItemCount(address, collection, LinkedItemFilter.PENDING_MAPPING)
  const missingMapping = useQuery({
    queryKey: [...linkedItemsKey(address, collection?.id), 'ids', LinkedItemFilter.PENDING_MAPPING],
    queryFn: async () =>
      (
        await fetchAllLinkedCollectionItems(
          address!,
          collection!.id,
          linkedItemFilterToQuery(LinkedItemFilter.PENDING_MAPPING)
        )
      ).map(item => item.id),
    enabled: !!address && !!collection && (missingCount.data ?? 0) > 0,
    staleTime: 30_000
  })
  const missingMappingIds = missingCount.data === 0 ? NO_IDS : missingMapping.data
  // A failed count fails open: hiding Publish would leave the creator stuck, and the publish run still gates anything invalid.
  const countFailed = unsynced.isError || missingCount.isError || missingMapping.isError
  return useMemo(() => {
    if (countFailed && collection) return true
    if (!collection || !curations || unsynced.data === undefined || missingMappingIds === undefined) return undefined
    return hasLinkedWork({
      itemCount: collection.itemCount,
      curations,
      unsynced: unsynced.data,
      missingMappingIds
    })
  }, [collection, curations, unsynced.data, missingMappingIds, countFailed])
}
