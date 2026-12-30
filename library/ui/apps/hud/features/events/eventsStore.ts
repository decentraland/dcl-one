// The events the Events page and the lobby hold, by id, and which of them each of their lists
// shows. One copy of an event serves the calendar, the day view, the banner, the lobby's cards and
// the detail, so a reminder set in one shows in all.

import type { EventData, EventPlace } from '@explorer-core/engine/protocol'
import { addDays, eventOn, eventStart, sameDay } from './eventFormat'

export type EventsQuery = 'range' | 'live' | 'highlighted' | 'day' | 'lobby'
export type QueryStatus = 'idle' | 'loading' | 'loaded' | 'failed'

export interface EventsQueryState {
  status: QueryStatus
  ids: string[]
  /** Each repeating event's dates as this list read them: another list can give fewer. */
  dates?: Record<string, string[]>
}

export interface EventsStore {
  byId: Record<string, EventData>
  queries: Record<EventsQuery, EventsQueryState>
  places: Record<string, EventPlace>
  /** The events that were reminded when their list was read. A card keeps the size it was given
   *  then: a reminder set afterwards changes its background, not its size. */
  remindedWhenRead: string[]
  pending: string[]
  /** The events the open community card lists, in its order. None of the Events page's or the
   *  lobby's lists reads them. */
  community: string[]
}

const idle = (): EventsQueryState => ({ status: 'idle', ids: [] })

export const emptyEventsStore = (): EventsStore => ({
  byId: {},
  queries: { range: idle(), live: idle(), highlighted: idle(), day: idle(), lobby: idle() },
  places: {},
  remindedWhenRead: [],
  pending: [],
  community: []
})

export type EventsAction =
  | { type: 'loading'; query: EventsQuery }
  | { type: 'loaded'; query: EventsQuery; events: EventData[] }
  | { type: 'failed'; query: EventsQuery }
  | { type: 'idle'; query: EventsQuery }
  | { type: 'attendingSent'; eventId: string }
  | { type: 'attendingDone'; eventId: string }
  | { type: 'attendingShown'; eventId: string; attending: boolean }
  | { type: 'places'; places: EventPlace[] }
  | { type: 'community'; events: EventData[]; append: boolean }
  | { type: 'reset' }
  | { type: 'resetAll' }

export function eventsReducer(store: EventsStore, action: EventsAction): EventsStore {
  switch (action.type) {
    // the lobby keeps showing its last list while it reads again, and after a failed read
    case 'loading':
      return { ...store, queries: { ...store.queries, [action.query]: { status: 'loading', ids: action.query === 'lobby' ? store.queries.lobby.ids : [] } } }
    case 'loaded': {
      const byId = { ...store.byId }
      // a reminder still out keeps showing as the player set it, and counted, whatever the list says
      for (const event of action.events) {
        const shown = store.pending.includes(event.id) ? store.byId[event.id]?.attending : undefined
        byId[event.id] = shown == null || shown === event.attending ? event : { ...event, attending: shown, total_attendees: Math.max(0, event.total_attendees + (shown ? 1 : -1)) }
      }
      const read = new Set(action.events.map((e) => e.id))
      const remindedWhenRead = [...store.remindedWhenRead.filter((id) => !read.has(id)), ...action.events.filter((e) => e.attending).map((e) => e.id)]
      const dates = Object.fromEntries(action.events.filter((e) => e.recurrent).map((e) => [e.id, e.recurrent_dates]))
      return { ...store, byId, remindedWhenRead, queries: { ...store.queries, [action.query]: { status: 'loaded', ids: action.events.map((e) => e.id), dates } } }
    }
    case 'failed':
      return { ...store, queries: { ...store.queries, [action.query]: { status: 'failed', ids: action.query === 'lobby' ? store.queries.lobby.ids : [] } } }
    case 'idle':
      return { ...store, queries: { ...store.queries, [action.query]: idle() } }
    case 'attendingSent':
      return store.pending.includes(action.eventId) ? store : { ...store, pending: [...store.pending, action.eventId] }
    case 'attendingDone':
      return { ...store, pending: store.pending.filter((id) => id !== action.eventId) }
    // the reminder as the player last set it, shown before the service answers (and put back if it refuses)
    case 'attendingShown': {
      const event = store.byId[action.eventId]
      if (event == null || event.attending === action.attending) return store
      const total_attendees = Math.max(0, event.total_attendees + (action.attending ? 1 : -1))
      return { ...store, byId: { ...store.byId, [event.id]: { ...event, attending: action.attending, total_attendees } } }
    }
    case 'places': {
      const places = { ...store.places }
      for (const place of action.places) places[place.id] = place
      return { ...store, places }
    }
    // A community card's events: held by id, so the detail and the reminder work on them, and in
    // the card's own list. The page's and the lobby's lists, and the sizes their cards were
    // given, stay as they were read.
    case 'community': {
      const ids = action.events.map((e) => e.id)
      const community = action.append ? [...store.community, ...ids.filter((id) => !store.community.includes(id))] : ids
      const listed = new Set([...community, ...Object.values(store.queries).flatMap((q) => q.ids)])
      const byId: Record<string, EventData> = {}
      // the events of the card before this one go, unless a list still shows them
      for (const [id, event] of Object.entries(store.byId)) if (listed.has(id) || !store.community.includes(id)) byId[id] = event
      for (const event of action.events) byId[event.id] = event
      return { ...store, byId, community }
    }
    case 'reset':
      return keepLobby(store)
    case 'resetAll':
      return emptyEventsStore()
  }
}

/** What the Events page closing leaves: the lobby's list and the open community card's, their
 *  events and their places. */
function keepLobby(store: EventsStore): EventsStore {
  const lobby = store.queries.lobby
  const empty = emptyEventsStore()
  const kept = new Set(lobby.status === 'idle' ? [] : lobby.ids)
  const byId: Record<string, EventData> = {}
  for (const id of [...kept, ...store.community]) if (store.byId[id] != null) byId[id] = store.byId[id]
  const places: Record<string, EventPlace> = {}
  for (const id of placeIds(Object.values(byId))) if (store.places[id] != null) places[id] = store.places[id]
  return {
    byId,
    queries: { ...empty.queries, lobby },
    community: store.community,
    places,
    remindedWhenRead: store.remindedWhenRead.filter((id) => kept.has(id)),
    // a reminder in flight settles after the page closes
    pending: store.pending
  }
}

const events = (store: EventsStore, query: EventsQuery): EventData[] => store.queries[query].ids.flatMap((id) => (store.byId[id] != null ? [store.byId[id]] : []))

export const highlightedEvents = (store: EventsStore): EventData[] => events(store, 'highlighted')
export const lobbyEvents = (store: EventsStore): EventData[] => events(store, 'lobby')
export const communityEvents = (store: EventsStore): EventData[] => store.community.flatMap((id) => (store.byId[id] != null ? [store.byId[id]] : []))

/** The events of `query` under each local day they start on, from `startDay` for `days` days, in start order: a
 *  repeating event once for each of its dates, as it is on that date. When the first day is today, the `ongoing`
 *  events live since an earlier day join it, after the live events that started today. */
function eventsByDay(store: EventsStore, query: EventsQuery, ongoing: EventsQuery, startDay: Date, days: number, now: Date): EventData[][] {
  const midnights = Array.from({ length: days + 1 }, (_, i) => addDays(startDay, i).getTime())
  const columns: EventData[][] = Array.from({ length: days }, () => [])
  for (const event of events(store, query)) {
    const next = eventStart(event)
    if (next == null) continue
    // the service can put the series' first start before the next ones
    const later = (store.queries[query].dates?.[event.id] ?? []).map((d) => new Date(d)).filter((d) => d > next)
    for (const start of [next, ...later]) {
      const index = midnights.findIndex((midnight, i) => start.getTime() >= midnight && start.getTime() < midnights[i + 1])
      if (index >= 0) columns[index].push(eventOn(event, start, now))
    }
  }
  const startOf = (event: EventData): number => Date.parse(event.next_start_at ?? '')
  for (const column of columns) column.sort((a, b) => startOf(a) - startOf(b))
  if (sameDay(startDay, now) && days > 0) {
    const since = events(store, ongoing).filter((e) => e.live && startOf(e) < midnights[0])
    columns[0].splice(columns[0].filter((e) => e.live).length, 0, ...since)
  }
  return columns
}

export const calendarColumns = (store: EventsStore, startDay: Date, days: number, now: Date = new Date()): EventData[][] => eventsByDay(store, 'range', 'live', startDay, days, now)
export const dayEvents = (store: EventsStore, day: Date, now: Date = new Date()): EventData[] => eventsByDay(store, 'day', 'day', day, 1, now)[0]

export function placeIds(list: EventData[]): string[] {
  return [...new Set(list.flatMap((e) => (e.place_id != null && e.place_id !== '' ? [e.place_id] : [])))]
}
