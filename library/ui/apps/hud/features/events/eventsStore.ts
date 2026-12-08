
import type { EventData, EventPlace } from '@explorer-core/engine/protocol'
import { addDays, eventStart, sameDay, startOfDay } from './eventFormat'

export type EventsQuery = 'range' | 'live' | 'highlighted' | 'day' | 'lobby'
export type QueryStatus = 'idle' | 'loading' | 'loaded' | 'failed'

export interface EventsQueryState {
  status: QueryStatus
  ids: string[]
}

export interface EventsStore {
  byId: Record<string, EventData>
  queries: Record<EventsQuery, EventsQueryState>
  places: Record<string, EventPlace>
  remindedWhenRead: string[]
  pending: string[]
}

const idle = (): EventsQueryState => ({ status: 'idle', ids: [] })

export const emptyEventsStore = (): EventsStore => ({
  byId: {},
  queries: { range: idle(), live: idle(), highlighted: idle(), day: idle(), lobby: idle() },
  places: {},
  remindedWhenRead: [],
  pending: []
})

export type EventsAction =
  | { type: 'loading'; query: EventsQuery }
  | { type: 'loaded'; query: EventsQuery; events: EventData[] }
  | { type: 'failed'; query: EventsQuery }
  | { type: 'idle'; query: EventsQuery }
  | { type: 'attendingSent'; eventId: string }
  | { type: 'attendingDone'; eventId: string; attending: boolean; failed: boolean }
  | { type: 'places'; places: EventPlace[] }
  | { type: 'reset' }
  | { type: 'resetAll' }

export function eventsReducer(store: EventsStore, action: EventsAction): EventsStore {
  switch (action.type) {
    case 'loading':
      return { ...store, queries: { ...store.queries, [action.query]: { status: 'loading', ids: action.query === 'lobby' ? store.queries.lobby.ids : [] } } }
    case 'loaded': {
      const byId = { ...store.byId }
      for (const event of action.events) byId[event.id] = event
      const read = new Set(action.events.map((e) => e.id))
      const remindedWhenRead = [...store.remindedWhenRead.filter((id) => !read.has(id)), ...action.events.filter((e) => e.attending).map((e) => e.id)]
      return { ...store, byId, remindedWhenRead, queries: { ...store.queries, [action.query]: { status: 'loaded', ids: action.events.map((e) => e.id) } } }
    }
    case 'failed':
      return { ...store, queries: { ...store.queries, [action.query]: { status: 'failed', ids: action.query === 'lobby' ? store.queries.lobby.ids : [] } } }
    case 'idle':
      return { ...store, queries: { ...store.queries, [action.query]: idle() } }
    case 'attendingSent':
      return store.pending.includes(action.eventId) ? store : { ...store, pending: [...store.pending, action.eventId] }
    case 'attendingDone': {
      const pending = store.pending.filter((id) => id !== action.eventId)
      const event = store.byId[action.eventId]
      if (action.failed || event == null || event.attending === action.attending) return { ...store, pending }
      const total_attendees = Math.max(0, event.total_attendees + (action.attending ? 1 : -1))
      return { ...store, pending, byId: { ...store.byId, [event.id]: { ...event, attending: action.attending, total_attendees } } }
    }
    case 'places': {
      const places = { ...store.places }
      for (const place of action.places) places[place.id] = place
      return { ...store, places }
    }
    case 'reset':
      return keepLobby(store)
    case 'resetAll':
      return emptyEventsStore()
  }
}

function keepLobby(store: EventsStore): EventsStore {
  const lobby = store.queries.lobby
  const empty = emptyEventsStore()
  if (lobby.status === 'idle') return { ...empty, pending: store.pending }
  const kept = new Set(lobby.ids)
  const byId: Record<string, EventData> = {}
  for (const id of lobby.ids) if (store.byId[id] != null) byId[id] = store.byId[id]
  const places: Record<string, EventPlace> = {}
  for (const id of placeIds(Object.values(byId))) if (store.places[id] != null) places[id] = store.places[id]
  return {
    byId,
    queries: { ...empty.queries, lobby },
    places,
    remindedWhenRead: store.remindedWhenRead.filter((id) => kept.has(id)),
    pending: store.pending
  }
}

const events = (store: EventsStore, query: EventsQuery): EventData[] => store.queries[query].ids.flatMap((id) => (store.byId[id] != null ? [store.byId[id]] : []))

export const highlightedEvents = (store: EventsStore): EventData[] => events(store, 'highlighted')
export const dayEvents = (store: EventsStore): EventData[] => events(store, 'day')
export const lobbyEvents = (store: EventsStore): EventData[] => events(store, 'lobby')

export function calendarColumns(store: EventsStore, startDay: Date, days: number, now: Date = new Date()): EventData[][] {
  const columns: EventData[][] = Array.from({ length: days }, () => [])
  for (const event of events(store, 'range')) {
    const start = eventStart(event)
    if (start == null) continue
    const index = columns.findIndex((_, i) => sameDay(start, addDays(startDay, i)))
    if (index >= 0) columns[index].push(event)
  }
  if (sameDay(startDay, startOfDay(now)) && days > 0) {
    let at = columns[0].filter((e) => e.live).length
    for (const event of events(store, 'live')) {
      const start = eventStart(event)
      if (start != null && start.getTime() < startDay.getTime()) columns[0].splice(at++, 0, event)
    }
  }
  return columns
}

export function placeIds(list: EventData[]): string[] {
  return [...new Set(list.flatMap((e) => (e.place_id != null && e.place_id !== '' ? [e.place_id] : [])))]
}
