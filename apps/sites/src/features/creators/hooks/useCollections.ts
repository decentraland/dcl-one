import { privateKey } from '@/data/lib/creators/queryKeys'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { fetchCollectionItemPreviews, fetchCollections } from '@/data/lib/creators/builder'
import {
  CollectionType,
  listFilterToParams,
  summarizeCollections,
  type CollectionListFilter,
  type CollectionSort
} from '@/data/lib/creators/collections'

export const COLLECTIONS_PAGE_SIZE = 8

export type CollectionsFilters = {
  page: number
  search: string
  status: CollectionListFilter
  sort?: CollectionSort
  limit?: number
  includeLinked?: boolean
}

export function useCollections(
  address: string | undefined,
  { page, search, status, sort, limit = COLLECTIONS_PAGE_SIZE, includeLinked = false }: CollectionsFilters
) {
  return useQuery({
    queryKey: privateKey(address, 'collections', page, search, status, sort, limit, includeLinked),
    queryFn: () =>
      fetchCollections(address!, {
        page,
        limit,
        q: search || undefined,
        sort,
        ...(includeLinked
          ? listFilterToParams(status)
          : { ...listFilterToParams(status), type: CollectionType.STANDARD })
      }),
    enabled: !!address,
    placeholderData: keepPreviousData,
    staleTime: 30_000
  })
}

export function useCollectionsSummary(address: string | undefined, search: string) {
  return useQuery({
    queryKey: privateKey(address, 'collections', 'summary', search),
    queryFn: () => fetchCollections(address!, { page: 1, limit: 1, q: search || undefined }),
    enabled: !!address,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    select: summarizeCollections
  })
}

export function useCollectionPreview(address: string | undefined, collectionId: string, itemCount: number) {
  return useQuery({
    queryKey: privateKey(address, 'collection-preview', collectionId),
    queryFn: () => fetchCollectionItemPreviews(address, collectionId),
    enabled: !!address && itemCount > 0,
    staleTime: 5 * 60_000
  })
}

const ALL_DRAFTS_LIMIT = 1000

export function useDraftCollections(address: string | undefined, enabled = true) {
  return useQuery({
    queryKey: privateKey(address, 'collections', 'drafts'),
    queryFn: () =>
      fetchCollections(address!, {
        page: 1,
        limit: ALL_DRAFTS_LIMIT,
        type: CollectionType.STANDARD,
        isPublished: false
      }),
    enabled: !!address && enabled,
    staleTime: 30_000,
    select: data => data.results
  })
}
