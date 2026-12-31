// usePlaces — owns the Places browser state (section / search / category / sort / Compatible Only)
// and drives the fetches, the way the desktop client does: the grid is a read of the places API's
// /destinations feed. Recent is the places the player visited, kept on this device; a search runs
// over every place whatever section it starts from. A `cancelled` flag drops stale responses (we
// don't abort: placesApi shares cached promises across consumers).

import { useCallback, useEffect, useRef, useState } from 'react'
import { getLogin } from '@explorer-core/features/auth/sso'
import { fetchPlaceAt, fetchRecents } from '@explorer-core/features/lobby/lobbyApi'
import { track } from '@explorer-core/lib/analytics'
import {
  BROWSE_ARGS,
  fetchDestinations,
  fetchPlaces,
  fetchWorlds,
  type DiscoverPlace,
  type PlacesResponse
} from '@explorer-core/features/places/placesApi'

export type PlacesSection = 'all' | 'recent' | 'favourites' | 'my'
/** `like_score` is the desktop client's Trending. */
export type PlacesSort = 'like_score' | 'most_active'

/** The destinations feed only matches a search this long; a shorter one reads the places and worlds lists. */
export const FEED_SEARCH_MIN = 3
/** Recent is never empty: before any visit it holds Genesis Plaza. */
const GENESIS_PLAZA = { x: 0, y: 0 }

export interface UsePlaces {
  places: DiscoverPlace[]
  total: number
  loading: boolean
  loadingMore: boolean
  hasMore: boolean
  loadMore: () => void
  retry: () => void
  error: string | null
  /** A personal section (Favorites, My Places) is open without a signed-in account, so there is nothing to read. */
  signedOut: boolean
  search: string
  setSearch: (s: string) => void
  category: string
  setCategory: (c: string) => void
  sort: PlacesSort
  setSort: (s: PlacesSort) => void
  /** SDK 7 scenes only. */
  compatibleOnly: boolean
  setCompatibleOnly: (on: boolean) => void
  section: PlacesSection
  setSection: (s: PlacesSection) => void
}

interface Page {
  data: DiscoverPlace[]
  total: number
  more: boolean
  signedOut?: boolean
}

export function usePlaces(account?: string | null, report = false): UsePlaces {
  const [places, setPlaces] = useState<DiscoverPlace[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [signedOut, setSignedOut] = useState(false)
  const [search, updateSearch] = useState('')
  // 'all' = no category filter
  const [category, updateCategory] = useState('all')
  const [sort, updateSort] = useState<PlacesSort>('like_score')
  const [compatibleOnly, updateCompatibleOnly] = useState(true)
  const [section, updateSection] = useState<PlacesSection>('all')
  const searching = search.trim() !== ''
  // A search covers every place; Recent is the visit history, which no filter applies to.
  const scope: PlacesSection = searching ? 'all' : section
  const personalAccount = scope === 'favourites' || scope === 'my' ? account?.toLowerCase() : undefined
  // Only the destinations feed takes the SDK filter: Recent takes no filter, and a short search reads the lists.
  const feed = scope !== 'recent' && !(searching && search.trim().length < FEED_SEARCH_MIN)
  // Favorites and My Places list everything the player saved or owns, whatever SDK built it.
  const sdk7Only = feed && scope === 'all' && compatibleOnly
  const key = JSON.stringify([search.trim(), scope === 'all' && !searching ? category : 'all', scope === 'recent' ? null : sort, sdk7Only, scope, personalAccount])
  const [page, setPage] = useState({ key, offset: 0 })
  const offset = page.key === key ? page.offset : 0
  // The query the shown rows answer: until it is the current one the rows are loading, from the
  // render that changes the query (the fetch starts in an effect after it).
  const [resultKey, setResultKey] = useState<string | null>(null)
  const rowsKey = useRef(key)
  const reported = useRef({ search, category, sort, compatibleOnly, section: scope })
  const [hasMore, setHasMore] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const setSearch = useCallback((value: string) => updateSearch(value.trim()), [])
  const setCategory = useCallback((value: string) => updateCategory(value), [])
  const setSort = useCallback((value: PlacesSort) => updateSort(value), [])
  const setCompatibleOnly = useCallback((value: boolean) => updateCompatibleOnly(value), [])
  const setSection = useCallback((value: PlacesSection) => updateSection(value), [])
  useEffect(() => {
    setPage((previous) => (previous.key === key ? previous : { key, offset: 0 }))
  }, [key])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)

    const q = search.trim()
    const categories = scope !== 'all' || searching || category === 'all' ? undefined : [category]

    // A short search: the places and worlds lists, each on its own. One that is down leaves the other's
    // results, as an empty page; both down is an error, so the player gets Retry rather than an empty list.
    const shortSearch = async (): Promise<Page> => {
      const args = { limit: BROWSE_ARGS.limit, offset, order_by: sort === 'like_score' ? ('like_score_best' as const) : ('most_active' as const), order: 'desc' as const, search: q }
      const [ps, ws] = await Promise.allSettled([fetchPlaces(args), fetchWorlds(args)])
      if (ps.status === 'rejected' && ws.status === 'rejected') throw ps.reason
      const orEmpty = (r: PromiseSettledResult<PlacesResponse>): PlacesResponse => (r.status === 'fulfilled' ? r.value : { ok: false, data: [], total: 0 })
      const [p, w] = [orEmpty(ps), orEmpty(ws)]
      return { data: [...p.data, ...w.data], total: p.total + w.total, more: offset + p.data.length < p.total || offset + w.data.length < w.total }
    }

    const recent = async (): Promise<Page> => {
      const visited = await fetchRecents()
      const plaza = visited.length === 0 ? await fetchPlaceAt(GENESIS_PLAZA.x, GENESIS_PLAZA.y) : null
      const data = plaza != null ? [plaza] : visited
      return { data, total: data.length, more: false }
    }

    const destinations = async (): Promise<Page> => {
      const personal = scope === 'favourites' || scope === 'my'
      const login = personal ? await getLogin() : null
      // A guest has no favourites or places to read: an empty section that asks to sign in, not an error to retry.
      if (personal && (!login || login.guest || (personalAccount != null && login.address.toLowerCase() !== personalAccount))) {
        return { data: [], total: 0, more: false, signedOut: true }
      }
      const response = await fetchDestinations(
        {
          limit: BROWSE_ARGS.limit,
          offset,
          order_by: sort,
          only_sdk7: sdk7Only || undefined,
          search: q || undefined,
          categories,
          only_favorites: scope === 'favourites' || undefined,
          owner: scope === 'my' ? login?.address : undefined
        },
        login ?? undefined
      )
      return { data: response.data, total: response.total, more: offset + response.data.length < response.total }
    }

    const run = scope === 'recent' ? recent() : feed ? destinations() : shortSearch()

    run
      .then(({ data, total, more, signedOut: needsSignIn = false }) => {
        if (cancelled) return
        if (report && offset === 0 && !needsSignIn) {
          const previous = reported.current
          reported.current = { search: q, category, sort, compatibleOnly, section: scope }
          if (q && previous.search !== q) track('places_searched', { results_count: total })
          if (previous.category !== category || previous.sort !== sort || previous.compatibleOnly !== compatibleOnly || previous.section !== scope) {
            track('places_filtered', {
              section: scope === 'favourites' ? 'favorites' : scope === 'my' ? 'myplaces' : scope === 'recent' ? 'recent' : 'browse',
              category,
              sortBy: sort === 'most_active' ? 'mostactive' : 'bestrated'
            })
          }
        }
        setSignedOut(needsSignIn)
        setTotal(total)
        const append = offset > 0 && rowsKey.current === key
        rowsKey.current = key
        setPlaces((previous) => (append ? [...new Map([...previous, ...data].map((place) => [place.id, place])).values()] : data))
        setResultKey(key)
        setHasMore(data.length > 0 && more)
        setLoading(false)
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : 'Failed to load places')
        setSignedOut(false)
        if (offset === 0) {
          setPlaces([])
          setTotal(0)
          setResultKey(key)
          setHasMore(false)
        }
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [search, searching, feed, category, sort, compatibleOnly, sdk7Only, scope, key, offset, attempt, personalAccount, report])

  const current = resultKey === key
  const loadingMore = current && loading && offset > 0
  const loadMore = useCallback((): void => {
    if (!loading && hasMore) setPage({ key, offset: offset + BROWSE_ARGS.limit })
  }, [loading, hasMore, key, offset])
  return {
    places: current ? places : [],
    total: current ? total : 0,
    loading: !current || (loading && !loadingMore),
    loadingMore,
    hasMore: current && hasMore,
    loadMore,
    retry: () => setAttempt((previous) => previous + 1),
    error,
    signedOut: current && signedOut,
    search,
    setSearch,
    category,
    setCategory,
    sort,
    setSort,
    compatibleOnly,
    setCompatibleOnly,
    section,
    setSection
  }
}
