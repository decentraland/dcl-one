import { useEffect, useMemo, useRef } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { errorCode, track } from '@/data/lib/creators/analytics'
import {
  BuilderServerError,
  isCollectionBusy,
  isReviewConflict,
  ValidationLimitError,
  appealCollectionCuration,
  fetchCollectionEvents,
  postCollectionComment,
  requestCollectionValidation
} from '@/data/lib/creators/builder'
import type { Collection } from '@/data/lib/creators/collections'
import { collectionCurationKey, collectionEventsKey, refreshReview } from './useCuration'
import { useFeatureFlag } from './useFeatureFlag'
import {
  getValidationAttemptsLeft,
  isValidationInProgress,
  type CollectionEvent,
  type ReviewParty
} from '@/data/lib/creators/events'
import { FeatureFlag } from '@/data/lib/creators/featureFlags'
import { captureError } from '@/data/lib/creators/monitoring'

/** Enough rows for the stage, the latest verdict and today's attempts in one page. Every page must ask for the same size: the server offsets by `limit * (page - 1)`. */
const EVENTS_PAGE_SIZE = 50

const RUNNING_POLL_MS = 10_000

type EventsPage = Awaited<ReturnType<typeof fetchCollectionEvents>> & { available: boolean }

async function fetchPage(address: string, collectionId: string, page: number, limit: number): Promise<EventsPage> {
  try {
    return { ...(await fetchCollectionEvents(address, collectionId, { page, limit })), available: true }
  } catch (error) {
    if (error instanceof BuilderServerError && error.status === 404) {
      return { results: [], total: 0, page, limit, available: false }
    }
    throw error
  }
}

function dedupe(events: CollectionEvent[]): CollectionEvent[] {
  const seen = new Set<string>()
  return events.filter(event => (seen.has(event.id) ? false : (seen.add(event.id), true)))
}

export function useCollectionEvents(address: string | undefined, collection: Collection | undefined, enabled = true) {
  const flag = useFeatureFlag(FeatureFlag.AUTO_CURATION_REVIEW_FLOW)
  const queryClient = useQueryClient()
  const collectionId = collection?.id
  const query = useInfiniteQuery({
    queryKey: collectionEventsKey(address, collectionId),
    queryFn: ({ pageParam }) => fetchPage(address!, collectionId!, pageParam, EVENTS_PAGE_SIZE),
    initialPageParam: 1,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((sum, page) => sum + page.results.length, 0)
      return loaded < lastPage.total && lastPage.results.length > 0 ? pages.length + 1 : undefined
    },
    enabled: !!address && !!collection?.isPublished && enabled && flag.enabled,
    staleTime: 30_000,
    refetchInterval: current => {
      const first = current.state.data?.pages[0]?.results
      return first && isValidationInProgress(first) ? RUNNING_POLL_MS : false
    }
  })
  useEffect(() => {
    if (query.isError) captureError(query.error, { flow: 'curation_events', collectionId })
  }, [query.isError, query.error, collectionId])

  const events = useMemo<CollectionEvent[] | null>(() => {
    const pages = query.data?.pages
    if (!pages?.length || !pages[0].available) return null
    return dedupe(pages.flatMap(page => page.results))
  }, [query.data])

  const latestId = events?.[0]?.id
  const seenLatest = useRef(latestId)
  useEffect(() => {
    if (seenLatest.current === latestId) return
    const wasLoaded = seenLatest.current !== undefined
    seenLatest.current = latestId
    if (wasLoaded) void queryClient.invalidateQueries({ queryKey: collectionCurationKey(address, collectionId) })
  }, [latestId, address, collectionId, queryClient])

  return { ...query, events, isAvailable: events !== null }
}

const RECENT_EVENTS_LIMIT = 10

export function useRecentCollectionEvents(
  address: string | undefined,
  collectionId: string | undefined,
  enabled: boolean
) {
  const flag = useFeatureFlag(FeatureFlag.AUTO_CURATION_REVIEW_FLOW)
  const query = useQuery({
    queryKey: [...collectionEventsKey(address, collectionId), 'recent'],
    queryFn: async (): Promise<CollectionEvent[] | null> => {
      const page = await fetchPage(address!, collectionId!, 1, RECENT_EVENTS_LIMIT)
      return page.available ? page.results : null
    },
    enabled: !!address && !!collectionId && enabled && flag.enabled,
    staleTime: 30_000
  })
  return { ...query, flagEnabled: flag.enabled }
}

function useRefreshReview(address: string | undefined) {
  const queryClient = useQueryClient()
  return (collectionId: string) => refreshReview(queryClient, address, collectionId)
}

export type RequestValidationVariables = { collection: Collection; events: CollectionEvent[] }

export function useRequestValidation(address: string | undefined) {
  const refresh = useRefreshReview(address)
  return useMutation({
    mutationFn: ({ collection }: RequestValidationVariables) => {
      if (!address) throw new Error('Wallet disconnected')
      return requestCollectionValidation(address, collection.id)
    },
    onSuccess: (_, { collection, events }) => {
      track('bd_validation_requested', {
        collection_id: collection.id,
        attempts_left: getValidationAttemptsLeft(events) - 1
      })
      refresh(collection.id)
    },
    onError: (error, { collection }) => {
      track('bd_validation_request_failed', { collection_id: collection.id, error: errorCode(error) })
      const expected = error instanceof ValidationLimitError || isReviewConflict(error) || isCollectionBusy(error)
      if (expected) refresh(collection.id)
      else captureError(error, { flow: 'curation_validate', collectionId: collection.id })
    }
  })
}

export type AppealVariables = { collection: Collection; note?: string }

export function useAppealCuration(address: string | undefined) {
  const refresh = useRefreshReview(address)
  return useMutation({
    mutationFn: ({ collection, note }: AppealVariables) => {
      if (!address) throw new Error('Wallet disconnected')
      return note
        ? appealCollectionCuration(address, collection.id, note)
        : appealCollectionCuration(address, collection.id)
    },
    onSuccess: (_, { collection, note }) => {
      track('bd_curation_appealed', { collection_id: collection.id, has_note: !!note })
      refresh(collection.id)
    },
    onError: (error, { collection }) => {
      track('bd_curation_appeal_failed', { collection_id: collection.id, error: errorCode(error) })
      if (isReviewConflict(error) || isCollectionBusy(error)) refresh(collection.id)
      else captureError(error, { flow: 'curation_appeal', collectionId: collection.id })
    }
  })
}

export type CommentVariables = {
  collection: Collection
  message: string
  itemId?: string
  role: ReviewParty
}

export function usePostComment(address: string | undefined) {
  const refresh = useRefreshReview(address)
  return useMutation({
    mutationFn: ({ collection, message, itemId }: CommentVariables) => {
      if (!address) throw new Error('Wallet disconnected')
      return postCollectionComment(address, collection.id, itemId ? { message, itemId } : { message })
    },
    onSuccess: (_, { collection, role, itemId, message }) => {
      track('bd_review_comment_posted', {
        collection_id: collection.id,
        role,
        has_item: !!itemId,
        length: message.length
      })
      refresh(collection.id)
    },
    onError: (error, { collection, role }) => {
      track('bd_review_comment_post_failed', { collection_id: collection.id, role, error: errorCode(error) })
      // A 409 is the review closing under the writer (approved meanwhile): fresh state hides the composer.
      if (isCollectionBusy(error) || isReviewConflict(error)) refresh(collection.id)
      else captureError(error, { flow: 'curation_comment', collectionId: collection.id })
    }
  })
}
