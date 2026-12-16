// The Places browser: the shared title bar (title, sections, Filter & Sort, search), the category chips
// on Explore or a section's header with its count, and a grid of cards that loads more as it scrolls.
// A search runs over every place; its header's back button returns to the section it started from.
// Shared by the in-world PlacesPage and the post-jump-in PlacesPicker; the host supplies a pick action.

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  BrowseLoading,
  Button,
  Chip,
  EmptyState,
  GeneralDiscover,
  GeneralDownArrow,
  GeneralFavorites,
  GeneralFilters,
  GeneralLeftArrow,
  GeneralSecondaryBarMyPlaces,
  GeneralVerifiedOutline,
  GeneralVisited,
  MapAll,
  MapArt,
  MapBusiness,
  MapEducation,
  MapFashion,
  MapGames,
  MapMusic,
  MapShop,
  MapSocial,
  MapSports,
  ScrollThumb,
  Spinner,
  TitleBar,
  type TitleBarSection
} from '@dcl/one-ui'
import { siteUrl } from '@hud-host'
import { OptionMenu, SearchField } from '../../design'
import { releasePointerFocus, useMenuOpener } from '../../lib/pressedWith'
import { PlaceCard } from './PlaceCard'
import { FEED_SEARCH_MIN, usePlaces, type PlacesSection, type PlacesSort } from './usePlaces'
import { isHiddenPlace, type DiscoverPlace } from '@explorer-core/features/places/placesApi'
import { placeAnalytics } from '@explorer-core/features/places/placesAnalytics'
import { track } from '@explorer-core/lib/analytics'
import { PLACE_CATEGORIES } from './placeCategories'
import styles from './PlacesPage.module.css'

const CARD_SECTION = { all: 'browse', recent: 'recent', favourites: 'favorites', my: 'myplaces' } as const

export interface PlaceCardOrigin {
  source: 'explore' | 'lobby'
  from_section: (typeof CARD_SECTION)[PlacesSection] | 'places_recent'
  is_startup: boolean
}

const SECTIONS: readonly (TitleBarSection & { id: PlacesSection })[] = [
  { id: 'all', label: 'Explore', icon: <GeneralDiscover size={20} /> },
  { id: 'recent', label: 'Recent', icon: <GeneralVisited size={20} /> },
  { id: 'favourites', label: 'Favorites', icon: <GeneralFavorites size={20} /> },
  { id: 'my', label: 'My Places', icon: <GeneralSecondaryBarMyPlaces size={20} /> }
]
const SECTION_TITLE: Record<PlacesSection, string> = { all: 'Explore', recent: 'Recent', favourites: 'Favorites', my: 'My Places' }

const CATEGORY_ICONS: Record<string, React.JSX.Element> = {
  all: <MapAll size={24} />,
  social: <MapSocial size={24} />,
  game: <MapGames size={24} />,
  music: <MapMusic size={24} />,
  art: <MapArt size={24} />,
  fashion: <MapFashion size={24} />,
  sports: <MapSports size={24} />,
  education: <MapEducation size={24} />,
  business: <MapBusiness size={24} />,
  shop: <MapShop size={24} />
}
const CATEGORIES = ['all', ...PLACE_CATEGORIES.map((c) => c.id)]

const SORTS: readonly { id: PlacesSort; label: string }[] = [
  { id: 'like_score', label: 'Trending' },
  { id: 'most_active', label: 'Most Active' }
]

const SEARCH_DEBOUNCE_MS = 300
/** The NAME claim page: a NAME gives the player a World of their own, the easiest first place. */
const NAMES_URL = siteUrl('/marketplace/names/claim')

function openLink(url: string): void {
  window.open(url, '_blank', 'noopener')
}

export function PlacesBrowser({
  account,
  columns,
  compact = false,
  analyticsSource,
  isStartup = false,
  onTravel,
  onPick
}: {
  account?: string | null
  /** The results grid's column count; unset, the page's five. */
  columns?: number
  compact?: boolean
  analyticsSource?: PlaceCardOrigin['source']
  isStartup?: boolean
  onTravel?: (place: DiscoverPlace, origin?: PlaceCardOrigin) => boolean
  onPick: (place: DiscoverPlace, origin?: PlaceCardOrigin) => void
}): React.JSX.Element {
  const places = usePlaces(account, analyticsSource != null)
  const { places: list, total, loading, loadingMore, hasMore, loadMore, retry, error, signedOut, search, setSearch, category, setCategory, sort, setSort, compatibleOnly, setCompatibleOnly, section, setSection } = places
  // Local input value, debounced into the hook's `search` so we don't refetch on every keystroke.
  const [draft, setDraft] = useState(search)
  // Filter & Sort: opened from the keyboard, its list takes the focus; from the pointer, neither keeps it.
  const filters = useMenuOpener()
  const filtersOpen = filters.openedWith != null
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setSearch(draft), SEARCH_DEBOUNCE_MS)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [draft, setSearch])

  const applySearch = (value: string): void => {
    if (timer.current) clearTimeout(timer.current)
    setDraft(value)
    setSearch(value)
  }
  const searching = search !== ''
  const closeFilters = filters.close

  const pickSection = (id: string): void => {
    const next = SECTIONS.find((s) => s.id === id)
    if (!next) return
    closeFilters()
    if (searching) applySearch('')
    setSection(next.id)
  }
  const explore = (): void => {
    applySearch('')
    setSection('all')
  }

  // Recent is the visit history: no sort or filter applies to it.
  const filterable = searching || section !== 'recent'
  const shortSearch = searching && search.length < FEED_SEARCH_MIN

  // A search or a personal section shows everything it returns: hiding is for the unfiltered browse only.
  const filtered = searching || section !== 'all'
  const mainList = useMemo(() => (filtered ? list : list.filter((p) => !isHiddenPlace(p))), [list, filtered])
  const scope: PlacesSection = searching ? 'all' : section
  // The lobby's visit rail and the full Places page keep their own Recent attribution.
  const fromSection = analyticsSource === 'lobby' && scope === 'recent' ? 'places_recent' : CARD_SECTION[scope]
  const origin: PlaceCardOrigin | undefined = analyticsSource && { source: analyticsSource, from_section: fromSection, is_startup: isStartup }
  const openPlace = (place: DiscoverPlace, index: number): void => {
    if (origin == null) {
      onPick(place)
      return
    }
    track('place_card_clicked', { ...placeAnalytics(place), ...origin, results_count: total, result_position: index + 1 })
    onPick(place, origin)
  }

  // The next page loads as the end of the grid scrolls into view; a failed page waits for Retry.
  const results = useRef<HTMLDivElement>(null)
  const end = useRef<HTMLDivElement>(null)
  const canLoadMore = !loading && !loadingMore && !error && hasMore
  useEffect(() => {
    const target = end.current
    if (!canLoadMore || target == null || typeof IntersectionObserver === 'undefined') return
    // A fresh observer for each page: one whose target stays in view (a short page) would not report it again.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore()
    }, { root: results.current, rootMargin: '0px 0px 400px 0px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [canLoadMore, loadMore, mainList.length])

  const header = searching ? (
    <div className={styles.listHead}>
      <Button square="md" iconOnly variant="translucent" aria-label="Back" tooltip="bottom" onClick={() => applySearch('')}>
        <GeneralLeftArrow size={24} />
      </Button>
      <h2 className={styles.listTitle}>{loading ? `Results for ‘${search}’` : `Results for ‘${search}’ (${total})`}</h2>
    </div>
  ) : section !== 'all' ? (
    <div className={styles.listHead}>
      <h2 className={styles.listTitle}>{loading ? SECTION_TITLE[section] : `${SECTION_TITLE[section]} (${total})`}</h2>
    </div>
  ) : (
    <div className={styles.categories} role="group" aria-label="Categories">
      {CATEGORIES.map((c) => (
        <Chip key={c} variant="pill" label={c} icon={CATEGORY_ICONS[c]} selected={c === category} onClick={() => setCategory(c)} />
      ))}
    </div>
  )

  const empty = searching ? (
    <EmptyState size="lg" title="No matches found" subtitle="Try another search or explore what’s popular right now." actions={[{ label: 'Explore places', onClick: explore }]} />
  ) : section === 'favourites' ? (
    <EmptyState
      size="lg"
      iconWash
      icon={<GeneralFavorites size={48} />}
      title={signedOut ? 'Sign in to save favorites' : 'Nothing saved yet'}
      subtitle={signedOut ? 'Sign in and add favorite Places to find them all here.' : 'Add favorite Places by tapping the heart on a place card or the map. You’ll find them all here.'}
      actions={[{ label: 'Explore places', onClick: explore }]}
    />
  ) : section === 'my' ? (
    <EmptyState
      size="lg"
      iconWash
      icon={<GeneralSecondaryBarMyPlaces size={48} />}
      title={signedOut ? 'Sign in to see your places' : 'Nothing here yet—but that’s easy to change'}
      subtitle={
        signedOut
          ? 'My Places shows the spaces you own or manage in Decentraland.'
          : 'My Places shows the spaces you own or manage in Decentraland. The easiest way to start is with a NAME, which unlocks your own World.'
      }
      actions={signedOut ? undefined : [{ label: 'Get a name', icon: <GeneralVerifiedOutline size={20} />, onClick: () => openLink(NAMES_URL) }]}
    />
  ) : (
    <EmptyState size="lg" title="No places here yet" subtitle="Try another category or explore what’s popular right now." actions={category === 'all' ? undefined : [{ label: 'Explore places', onClick: () => setCategory('all') }]} />
  )

  return (
    <div className={compact ? `${styles.browser} ${styles.compact}` : styles.browser}>
      <TitleBar
        variant="places"
        headingLevel={1}
        className={styles.header}
        sections={SECTIONS}
        sectionsLabel="Places sections"
        // a search's results are Explore's; Back returns to the section it started from
        activeId={searching ? 'all' : section}
        onSelect={pickSection}
        controls={{
          filters: (
            <div className={styles.filterWrap}>
              <Button appearance="hud" variant="light" className={styles.filterButton} aria-haspopup="menu" aria-expanded={filtersOpen} disabled={!filterable} onClick={(event) => (filtersOpen ? (releasePointerFocus(event), closeFilters()) : filters.press(event))}>
                <GeneralFilters size={24} />
                <span className={styles.filterLabel}>Filter &amp; Sort</span>
                <GeneralDownArrow size={24} className={filtersOpen ? styles.chevronOpen : undefined} />
              </Button>
              {filtersOpen && filterable && (
                <OptionMenu
                  className={styles.filterMenu}
                  onClose={closeFilters}
                  focusOnOpen={filters.openedWith === 'keyboard'}
                  sections={[
                    { label: 'Sort by', options: SORTS, value: sort, onChange: (id) => setSort(id as PlacesSort) },
                    {
                      kind: 'toggle',
                      label: 'View',
                      options: [
                        // A 1–2 character search reads the place and world lists, which take no SDK filter: the box
                        // says so rather than claim a filter the results do not follow.
                        shortSearch
                          ? { id: 'compatible', label: 'Compatible Only', checked: false, disabled: true, note: 'Search 3 or more characters to use it', onChange: setCompatibleOnly }
                          : { id: 'compatible', label: 'Compatible Only', checked: compatibleOnly, onChange: setCompatibleOnly }
                      ]
                    }
                  ]}
                />
              )}
            </div>
          ),
          /* Enter applies the box at once; the cancel key empties it, and the next one leaves it to the session, which blurs it. */
          search: <SearchField variant="light" role="searchbox" label="Search places" placeholder="Search" value={draft} onChange={setDraft} onSubmit={applySearch} onClear={() => applySearch('')} clearOnCancel />
        }}
      />

      {header}

      {/* the search the hook runs is the trimmed box: the results answer the box once they match */}
      <div className={styles.resultsArea}>
        <div ref={results} className={styles.results} role="region" aria-label="Places results" aria-busy={loading || loadingMore || draft.trim() !== search}>
          {loading ? (
            <BrowseLoading />
          ) : error && list.length === 0 ? (
            <EmptyState variant="inline" tone="error" title="Couldn't load places" subtitle={error} actions={[{ label: 'Retry', onClick: retry }]} />
          ) : mainList.length === 0 ? (
            empty
          ) : (
            <div className={styles.grid} style={columns != null ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } : undefined}>
              {mainList.map((place, index) => (
                <PlaceCard key={place.id} place={place} onClick={() => openPlace(place, index)} onTravel={onTravel && ((picked) => onTravel(picked, origin))} />
              ))}
            </div>
          )}
          {error && list.length > 0 && (
            <EmptyState variant="inline" tone="error" title="Couldn't load more places" subtitle={error} actions={[{ label: 'Retry', onClick: retry }]} />
          )}
          {loadingMore && (
            <div className={styles.more}>
              <Spinner variant="light" size={40} label="Loading more places" />
            </div>
          )}
          {canLoadMore && <div ref={end} className={styles.end} aria-hidden="true" />}
        </div>
        <ScrollThumb target={results} className={styles.resultsThumb} />
      </div>
    </div>
  )
}
