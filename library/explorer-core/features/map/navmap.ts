// The full-screen map's panel: search, results, place and event panels, result markers, and the back button's history.
// A search, a place and an event are each one history entry; opening one of the kind on top replaces it, so back returns to the previous kind of screen.

import {
  SEARCH_PAGE_SIZE,
  emptyPlace,
  fetchEventsAt,
  fetchPlaceAt,
  isWorldPlace,
  searchPlaces,
  type MapSearch,
  type MapSearchResult,
  type MapSort
} from './mapApi'
import type { EventData } from '../../engine/protocol'
import type { DiscoverPlace } from '../places/placesApi'
import { parseParcel, type Vec2 } from './mapCoords'
import { resultMarkers, type PlaceMarker } from './mapMarkers'
import { CAMERA_MOVE_SECONDS } from './mapZoom'

export type CategoryKey = 'all' | 'favorites' | 'social' | 'music' | 'art' | 'game' | 'fashion' | 'education' | 'shop' | 'sports' | 'business'

export interface Category {
  key: CategoryKey
  name: string
}

export const CATEGORIES: readonly Category[] = [
  { key: 'all', name: 'All' },
  { key: 'favorites', name: 'Favorites' },
  { key: 'social', name: 'Social' },
  { key: 'music', name: 'Music' },
  { key: 'art', name: 'Art' },
  { key: 'game', name: 'Game' },
  { key: 'fashion', name: 'Fashion' },
  { key: 'education', name: 'Education' },
  { key: 'shop', name: 'Shop' },
  { key: 'sports', name: 'Sports' },
  { key: 'business', name: 'Business' }
]

const categoryName = (key: CategoryKey): string => CATEGORIES.find((c) => c.key === key)?.name ?? ''

export type PanelSection = 'search' | 'place' | 'event'

interface SearchParams {
  text: string
  category: CategoryKey | null
  favorites: boolean
  sort: MapSort
  page: number
}

export interface PlaceView {
  place: DiscoverPlace
  origin: Vec2 | null
  landOnOrigin: boolean
  liveEvent: EventData | null
  visit: number
}

export interface EventView {
  event: EventData
  place: DiscoverPlace
  visit: number
}

export interface NavmapSnapshot {
  section: PanelSection
  expanded: boolean
  handle: 'collapse' | 'expand' | null
  input: {
    text: string
    interactable: boolean
    back: boolean
    clear: boolean
    category: CategoryKey | null
  }
  chip: CategoryKey | null
  sort: MapSort
  results: {
    shown: boolean
    loading: boolean
    places: DiscoverPlace[]
    live: ReadonlySet<string>
    page: number
    total: number
  }
  place: PlaceView | null
  event: EventView | null
  searchMarkers: PlaceMarker[]
  categoryMarkers: PlaceMarker[]
  markerCategory: CategoryKey | null
  categoryLayer: boolean
  resultHover: string | null
  resultSelected: string | null
}

type Entry =
  | { type: 'search'; params: SearchParams; result: MapSearchResult | null; live: Set<string> | null }
  | { type: 'place'; place: DiscoverPlace; events: EventData[] | null }
  | { type: 'event'; event: EventData; place: DiscoverPlace | null }

export interface NavmapEffects {
  moveCamera: (parcel: Vec2, seconds: number) => void
}

export interface NavmapApi {
  searchPlaces: typeof searchPlaces
  fetchPlaceAt: typeof fetchPlaceAt
  fetchEventsAt: typeof fetchEventsAt
}

const DEFAULT_API: NavmapApi = { searchPlaces, fetchPlaceAt, fetchEventsAt }

const INITIAL: NavmapSnapshot = {
  section: 'search',
  expanded: false,
  handle: null,
  input: { text: '', interactable: true, back: false, clear: false, category: null },
  chip: null,
  sort: 'most_active',
  results: { shown: true, loading: false, places: [], live: new Set(), page: 0, total: 0 },
  place: null,
  event: null,
  searchMarkers: [],
  categoryMarkers: [],
  markerCategory: null,
  categoryLayer: false,
  resultHover: null,
  resultSelected: null
}

export class Navmap {
  private state: NavmapSnapshot = INITIAL
  private readonly listeners = new Set<() => void>()
  private history: Entry[] = []
  private searchText = ''
  private category: CategoryKey | null = null
  private favorites = false
  // the panel shows one view at a time, so a newer request of any kind supersedes one still in flight
  private viewRun = 0
  private visits = 0
  private effects: NavmapEffects = { moveCamera: () => {} }

  constructor(private readonly api: NavmapApi = DEFAULT_API) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readonly getSnapshot = (): NavmapSnapshot => this.state

  setEffects(effects: NavmapEffects): void {
    this.effects = effects
  }

  private set(patch: Partial<NavmapSnapshot>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((l) => l())
  }

  private setInput(patch: Partial<NavmapSnapshot['input']>): void {
    this.set({ input: { ...this.state.input, ...patch } })
  }

  activate(): void {
    this.set({ results: { ...this.state.results, shown: true } })
  }

  deactivate(): void {
    this.history = []
    this.viewRun++
    this.clearInput()
  }

  expand(): void {
    this.set({ expanded: true, handle: 'collapse' })
  }

  collapse(): void {
    this.set({ expanded: false, handle: 'expand', input: { ...this.state.input, back: false, category: null } })
  }

  private togglePanel(active: boolean): void {
    if (active && !this.state.expanded) this.expand()
    else if (!active) this.set({ expanded: false, handle: null, input: { ...this.state.input, back: false, category: null } })
  }

  typeText(text: string): void {
    this.category = null
    this.searchText = text
    this.setInput({ text, clear: text !== '' })
  }

  clearInput(): void {
    this.supersedeSearch()
    this.category = null
    this.searchText = ''
    this.togglePanel(false)
    this.set({
      input: { text: '', interactable: true, back: false, clear: false, category: null },
      chip: null,
      searchMarkers: [],
      categoryMarkers: [],
      resultHover: null,
      resultSelected: null
    })
  }

  private updateFilterAndSorting(favorites: boolean, sort: MapSort): void {
    this.favorites = favorites
    this.set({ sort, searchMarkers: [], categoryMarkers: [], resultHover: null, resultSelected: null })
  }

  submitSearch(): void {
    this.updateFilterAndSorting(false, this.state.sort)
    this.togglePanel(this.searchText !== '')
    void this.search({ text: this.searchText, category: null, favorites: false, sort: this.state.sort, page: 0 })
  }

  setSort(sort: MapSort): void {
    this.updateFilterAndSorting(this.favorites, sort)
    void this.search({ text: this.searchText, category: this.category, favorites: this.favorites, sort, page: 0 })
  }

  selectCategory(key: CategoryKey | null): void {
    if (this.state.chip != null && key != null && key !== this.state.chip) this.selectCategory(null)
    this.updateFilterAndSorting(key === 'favorites', this.state.sort)
    if (key == null) {
      this.set({ categoryLayer: false })
      this.clearInput()
      return
    }
    this.set({ chip: key, categoryLayer: true })
    this.togglePanel(true)
    this.searchText = ''
    this.category = key
    void this.search({ text: '', category: key, favorites: key === 'favorites', sort: this.state.sort, page: 0 })
  }

  turnPage(delta: 1 | -1): void {
    const top = this.history[this.history.length - 1]
    if (top?.type !== 'search') return
    void this.search({ ...top.params, page: top.params.page + delta })
  }

  private async search(params: SearchParams): Promise<void> {
    await this.showSearch({ type: 'search', params, result: null, live: null }, true)
  }

  private async showSearch(entry: Extract<Entry, { type: 'search' }>, fresh = false): Promise<void> {
    const run = ++this.viewRun
    const { params } = entry
    this.favorites = params.favorites
    this.set({
      section: 'search',
      sort: params.sort,
      searchMarkers: [],
      categoryMarkers: [],
      resultHover: null,
      resultSelected: null,
      results: { shown: true, loading: true, places: [], live: new Set(), page: params.page, total: 0 },
      input: {
        ...this.state.input,
        text: params.text !== '' ? params.text : params.category != null ? categoryName(params.category) : '',
        clear: params.category != null || this.searchText !== '',
        category: params.category,
        interactable: params.category == null
      }
    })

    try {
      entry.result ??= await this.api.searchPlaces(toSearch(params))
    } catch {
      entry.result = { places: [], total: 0 }
    }
    if (run !== this.viewRun) return
    const { places, total } = entry.result
    this.set({ results: { ...this.state.results, loading: false, places, total } })
    if (fresh) this.push(entry)

    if (entry.live == null) {
      const bases: Vec2[] = []
      for (const place of places) {
        const base = parseParcel(place.base_position)
        if (base != null) bases.push(base)
      }
      const live = new Set<string>()
      try {
        for (const event of await this.api.fetchEventsAt(bases, true)) if (event.live === true) live.add(`${event.x},${event.y}`)
      } catch {
        // the list still stands without its live badges
      }
      entry.live = live
    }
    if (run !== this.viewRun) return
    this.set({ results: { ...this.state.results, live: entry.live } })

    const markers = resultMarkers(places)
    if (params.category != null) this.set({ categoryMarkers: markers, markerCategory: params.category, searchMarkers: [] })
    else this.set({ searchMarkers: markers, categoryMarkers: [] })
  }

  private supersedeSearch(): void {
    this.viewRun++
    if (this.state.results.loading) this.set({ results: NO_RESULTS })
  }

  hoverResult(place: DiscoverPlace, hovered: boolean): void {
    if (isWorldPlace(place)) return
    this.set({ resultHover: hovered ? place.base_position : null })
  }

  clickResult(place: DiscoverPlace): void {
    if (!isWorldPlace(place)) this.set({ resultSelected: place.base_position, resultHover: null })
    void this.selectPlace(place, { fromSearch: true })
  }

  async selectPlace(place: DiscoverPlace, options: { fromSearch?: boolean; origin?: Vec2 | null; landOnOrigin?: boolean } = {}): Promise<boolean> {
    const { fromSearch = false, origin = null, landOnOrigin = false } = options
    this.supersedeSearch()
    if (!fromSearch) this.set({ searchMarkers: [], categoryMarkers: [], resultHover: null, resultSelected: null })
    if (!isWorldPlace(place)) {
      const first = parseParcel(place.positions[0])
      if (first != null) this.effects.moveCamera(first, CAMERA_MOVE_SECONDS)
    }
    const entry: Entry = { type: 'place', place, events: null }
    // the place is on screen before its events are read, so back must find it from then
    this.push(entry)
    return this.showPlace(entry, { fromSearch, origin, landOnOrigin })
  }

  async selectParcel(parcel: Vec2, fromSearch: boolean): Promise<boolean> {
    const run = ++this.viewRun
    let place: DiscoverPlace | null = null
    try {
      place = await this.api.fetchPlaceAt(parcel)
    } catch {
      place = null
    }
    if (run !== this.viewRun) return false
    return this.selectPlace(place ?? emptyPlace(parcel), { fromSearch, origin: parcel })
  }

  async selectParcelAsHome(parcel: Vec2): Promise<boolean> {
    const run = ++this.viewRun
    let place: DiscoverPlace | null = null
    try {
      place = await this.api.fetchPlaceAt(parcel)
    } catch {
      place = null
    }
    if (run !== this.viewRun) return false
    return this.selectPlace(place ?? emptyPlace(parcel), { fromSearch: true, origin: parcel, landOnOrigin: true })
  }

  private async showPlace(
    entry: Extract<Entry, { type: 'place' }>,
    params: { fromSearch: boolean; origin: Vec2 | null; landOnOrigin: boolean } | null
  ): Promise<boolean> {
    const run = ++this.viewRun
    const { place } = entry
    this.set({
      section: 'place',
      expanded: true,
      handle: 'collapse',
      place: { place, origin: params?.origin ?? null, landOnOrigin: params?.landOnOrigin === true, liveEvent: null, visit: ++this.visits },
      input: { text: place.title, interactable: false, clear: true, back: params?.fromSearch === true, category: null }
    })
    if (entry.events == null) {
      const parcels: Vec2[] = []
      for (const p of place.positions) {
        const parcel = parseParcel(p)
        if (parcel != null) parcels.push(parcel)
      }
      try {
        entry.events = await this.api.fetchEventsAt(parcels, true)
      } catch {
        entry.events = []
      }
    }
    if (run !== this.viewRun) return false
    const view = this.state.place
    if (view != null && view.place === place && entry.events.length > 0) this.set({ place: { ...view, liveEvent: entry.events[0] } })
    return true
  }

  updatePlace(place: DiscoverPlace): void {
    const view = this.state.place
    if (view == null || view.place.id !== place.id) return
    const top = this.history[this.history.length - 1]
    if (top?.type === 'place' && top.place.id === place.id) top.place = place
    this.set({ place: { ...view, place } })
  }

  async selectEvent(event: EventData, place: DiscoverPlace | null = null): Promise<void> {
    this.supersedeSearch()
    const entry: Entry = { type: 'event', event, place }
    if (await this.showEvent(entry)) this.push(entry)
  }

  private async showEvent(entry: Extract<Entry, { type: 'event' }>): Promise<boolean> {
    const run = ++this.viewRun
    const { event } = entry
    this.set({ section: 'event', expanded: true, handle: 'collapse' })
    if (entry.place == null) {
      const at = { x: event.coordinates?.[0] ?? event.x, y: event.coordinates?.[1] ?? event.y }
      try {
        entry.place = (await this.api.fetchPlaceAt(at)) ?? emptyPlace(at)
      } catch {
        entry.place = emptyPlace(at)
      }
    }
    if (run !== this.viewRun) return false
    this.set({
      event: { event, place: entry.place, visit: ++this.visits },
      input: { ...this.state.input, text: event.name, interactable: false, back: true, category: null }
    })
    return true
  }

  updateEvent(event: EventData): void {
    const view = this.state.event
    if (view == null || view.event.id !== event.id) return
    const top = this.history[this.history.length - 1]
    if (top?.type === 'event' && top.event.id === event.id) top.event = event
    this.set({ event: { ...view, event } })
  }

  private push(entry: Entry): void {
    const top = this.history[this.history.length - 1]
    if (top != null && top.type === entry.type) this.history.pop()
    this.history.push(entry)
  }

  async back(): Promise<void> {
    const last = this.history.pop()
    if (last == null) return
    this.viewRun++
    if (last.type === 'search') this.set({ results: NO_RESULTS })
    else if (last.type === 'place') this.setInput({ interactable: true, back: false })
    else this.clearInput()
    const top = this.history[this.history.length - 1]
    if (top == null) return
    if (top.type === 'search') await this.showSearch(top)
    else if (top.type === 'place') await this.showPlace(top, null)
    else await this.showEvent(top)
  }
}

const NO_RESULTS: NavmapSnapshot['results'] = { shown: false, loading: false, places: [], live: new Set(), page: 0, total: 0 }

function toSearch(params: SearchParams): MapSearch {
  return {
    text: params.text,
    category: params.category == null || params.category === 'all' || params.category === 'favorites' ? '' : params.category,
    favorites: params.favorites,
    sort: params.sort,
    page: params.page
  }
}

export function pagination(total: number, page: number): { shown: boolean; next: boolean; prev: boolean } {
  return { shown: total >= SEARCH_PAGE_SIZE, next: (page + 1) * SEARCH_PAGE_SIZE < total, prev: page > 0 }
}
