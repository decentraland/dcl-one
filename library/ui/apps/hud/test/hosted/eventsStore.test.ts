import { afterEach, describe, expect, it, vi } from 'vitest'
import { addDays, startOfDay } from '../../features/events/eventFormat'
import { calendarColumns, communityEvents, dayEvents, emptyEventsStore, eventsReducer, lobbyEvents, placeIds, type EventsStore } from '../../features/events/eventsStore'
import type { EventData } from '@explorer-core/engine/protocol'
import { eventAt } from './eventFixtures'

const now = new Date(2026, 8, 8, 12, 0, 0)
const today = startOfDay(now)
const at = (dayOffset: number, hour: number): Date => new Date(today.getFullYear(), today.getMonth(), today.getDate() + dayOffset, hour)

const loaded = (store: EventsStore, query: 'range' | 'live' | 'day' | 'highlighted' | 'lobby', events: EventData[]): EventsStore => eventsReducer(store, { type: 'loaded', query, events })
const ids = (columns: EventData[][]): string[][] => columns.map((c) => c.map((e) => e.id))

describe('events store', () => {
  it('puts each event under the local day it starts on, and drops those before the first day', () => {
    const store = loaded(emptyEventsStore(), 'range', [eventAt('yesterday', at(-1, 23)), eventAt('a', at(0, 0)), eventAt('b', at(0, 23)), eventAt('c', at(2, 9)), eventAt('late', at(5, 1))])
    expect(ids(calendarColumns(store, today, 5, now))).toEqual([['a', 'b'], [], ['c'], [], []])
  })

  it('adds events live since an earlier day to today, after the live events that started today', () => {
    let store = loaded(emptyEventsStore(), 'range', [eventAt('liveToday', at(0, 11), { live: true }), eventAt('later', at(0, 20))])
    store = loaded(store, 'live', [eventAt('liveToday', at(0, 11), { live: true }), eventAt('liveSinceYesterday', at(-1, 9), { live: true })])
    expect(ids(calendarColumns(store, today, 2, now))).toEqual([['liveToday', 'liveSinceYesterday', 'later'], []])
    expect(ids(calendarColumns(store, addDays(today, 1), 2, now))).toEqual([[], []])
  })

  describe('an event that repeats', () => {
    const HOUR = 60 * 60 * 1000
    /** Repeats at each of `starts`, the first of them its next; `past` are dates the service still sends before it. */
    const repeating = (id: string, starts: Date[], extra: Partial<EventData> = {}, past: Date[] = []): EventData =>
      eventAt(id, starts[0], { recurrent: true, recurrent_dates: [...past, ...starts].map((d) => d.toISOString()), ...extra })
    const daily = (from: number, count: number, hour: number): Date[] => Array.from({ length: count }, (_, i) => at(from + i, hour))
    const starts = (column: EventData[]): Array<string | null> => column.map((e) => e.next_start_at)
    const iso = (...dates: Date[]): string[] => dates.map((d) => d.toISOString())

    it('is under each of its dates in the columns, at that date', () => {
      const store = loaded(emptyEventsStore(), 'range', [repeating('daily', daily(0, 10, 18)), eventAt('once', at(1, 20)), repeating('weekly', [at(2, 9), at(9, 9)])])
      const columns = calendarColumns(store, today, 5, now)
      expect(ids(columns)).toEqual([['daily'], ['daily', 'once'], ['weekly', 'daily'], ['daily'], ['daily']])
      expect(columns.map((c) => c.find((e) => e.id === 'daily')?.next_start_at)).toEqual(iso(...daily(0, 5, 18)))
      expect(columns[3][0]).toMatchObject({ next_finish_at: at(3, 20).toISOString(), live: false })
      expect(ids(calendarColumns(store, addDays(today, 5), 5, now))).toEqual([['daily'], ['daily'], ['daily'], ['daily'], ['weekly', 'daily']])
    })

    it('leaves out the dates before its next start, which the service sends its first of', () => {
      const store = loaded(emptyEventsStore(), 'range', [repeating('w', [at(1, 9), at(8, 9)], {}, [at(-13, 9), at(0, 9)])])
      expect(ids(calendarColumns(store, today, 3, now))).toEqual([[], ['w'], []])
    })

    it('is in a day once for each of its dates there', () => {
      const store = loaded(emptyEventsStore(), 'day', [repeating('hourly', Array.from({ length: 40 }, (_, i) => new Date(at(0, 12).getTime() + i * HOUR)), { duration: HOUR / 2, live: true })])
      const list = dayEvents(store, addDays(today, 1), now)
      expect(starts(list)).toEqual(iso(...Array.from({ length: 24 }, (_, i) => at(1, i))))
      expect(list.some((e) => e.live)).toBe(false)
    })

    it('is live on its next date only, and on a later one that already started', () => {
      const store = loaded(emptyEventsStore(), 'range', [repeating('r', [at(0, 11), at(0, 12), at(0, 13)], { live: true, duration: 90 * 60 * 1000 })])
      expect(calendarColumns(store, today, 1, now)[0].map((e) => e.live)).toEqual([true, true, false])
    })

    it('live since yesterday is in today for that date and for the one that starts tonight', () => {
      const show = repeating('late', [at(-1, 23), at(0, 23), at(1, 23)], { live: true, duration: 14 * HOUR })
      let store = loaded(emptyEventsStore(), 'range', [show, eventAt('noon', at(0, 12), { live: true }), eventAt('dinner', at(0, 20))])
      store = loaded(store, 'live', [show, eventAt('noon', at(0, 12), { live: true })])
      const columns = calendarColumns(store, today, 2, now)
      expect(ids(columns)).toEqual([['noon', 'late', 'dinner', 'late'], ['late']])
      expect(starts(columns[0]).filter((_, i) => columns[0][i].id === 'late')).toEqual(iso(at(-1, 23), at(0, 23)))
      expect(columns[0].map((e) => e.live)).toEqual([true, true, false, false])
      store = loaded(store, 'day', [show, eventAt('noon', at(0, 12), { live: true }), eventAt('dinner', at(0, 20))])
      expect(dayEvents(store, today, now)).toEqual(columns[0])
      expect(ids([dayEvents(store, addDays(today, 1), now)])).toEqual([['late']])
    })

    it('keeps the dates its own list read when another list knows fewer', () => {
      let store = loaded(emptyEventsStore(), 'range', [repeating('daily', daily(0, 20, 18))])
      store = loaded(store, 'highlighted', [repeating('daily', daily(0, 10, 18))])
      expect(ids(calendarColumns(store, addDays(today, 12), 3, now))).toEqual([['daily'], ['daily'], ['daily']])
    })

    describe('in New York, on a day the clocks change', () => {
      afterEach(() => vi.unstubAllEnvs())

      // every day at 04:30 UTC: 00:30 in summer time, 23:30 of the day before in winter time
      it.each([
        ['2026-11-01', 25, ['2026-11-01T04:30:00.000Z', '2026-11-02T04:30:00.000Z']],
        ['2027-03-14', 23, []]
      ])('has the dates of %s, a day of %i hours', (date, hours, expected) => {
        vi.stubEnv('TZ', 'America/New_York')
        const [year, month, dayOfMonth] = date.split('-').map(Number)
        const day = new Date(year, month - 1, dayOfMonth)
        expect((addDays(day, 1).getTime() - day.getTime()) / HOUR).toBe(hours)
        const from = Date.parse(`${date}T04:30:00Z`)
        const event = repeating('daily', Array.from({ length: 7 }, (_, i) => new Date(from + (i - 3) * 24 * HOUR)))
        const store = loaded(loaded(emptyEventsStore(), 'range', [event]), 'day', [event])
        expect(starts(dayEvents(store, day, addDays(day, -3)))).toEqual(expected)
        // the days beside it have one each
        expect(calendarColumns(store, addDays(day, -1), 3, addDays(day, -3)).map(starts)).toEqual([[expect.any(String)], expected, [expect.any(String)]])
      })
    })
  })

  it('keeps one copy of an event for every list, so a reminder shows in each', () => {
    const event = eventAt('a', at(1, 10), { total_attendees: 2 })
    let store = loaded(loaded(emptyEventsStore(), 'range', [event]), 'day', [event])
    store = eventsReducer(store, { type: 'attendingSent', eventId: 'a' })
    expect(store.pending).toEqual(['a'])
    store = eventsReducer(store, { type: 'attendingShown', eventId: 'a', attending: true })
    expect(store.byId.a).toMatchObject({ attending: true, total_attendees: 3 })
    expect(calendarColumns(store, today, 2, now)[1][0].attending).toBe(true)
    store = eventsReducer(store, { type: 'attendingDone', eventId: 'a' })
    expect(store.pending).toEqual([])
    expect(store.byId.a).toMatchObject({ attending: true, total_attendees: 3 })
  })

  it('puts the reminder back when it is shown as it was, and keeps it while a list read arrives meanwhile', () => {
    let store = loaded(emptyEventsStore(), 'range', [eventAt('a', at(1, 10), { total_attendees: 2 })])
    store = eventsReducer(store, { type: 'attendingSent', eventId: 'a' })
    store = eventsReducer(store, { type: 'attendingShown', eventId: 'a', attending: true })
    store = loaded(store, 'day', [eventAt('a', at(1, 10), { total_attendees: 2 })])
    expect(store.byId.a.attending).toBe(true)
    store = eventsReducer(store, { type: 'attendingShown', eventId: 'a', attending: false })
    store = eventsReducer(store, { type: 'attendingDone', eventId: 'a' })
    expect(store.pending).toEqual([])
    expect(store.byId.a).toMatchObject({ attending: false, total_attendees: 2 })
  })

  it('lists each place once', () => {
    expect(placeIds([eventAt('a', now, { place_id: 'p1' }), eventAt('b', now, { place_id: 'p1' }), eventAt('c', now), eventAt('d', now, { place_id: 'p2' })])).toEqual(['p1', 'p2'])
  })

  it("keeps the lobby's list, its events and their places when the Events page resets", () => {
    let store = loaded(emptyEventsStore(), 'lobby', [eventAt('lobby', at(0, 18), { place_id: 'p1', attending: true })])
    store = loaded(store, 'range', [eventAt('page', at(1, 10), { place_id: 'p2' })])
    store = eventsReducer(store, { type: 'places', places: [{ id: 'p1', title: 'One', world_name: null, base_position: '0,0' }, { id: 'p2', title: 'Two', world_name: null, base_position: '1,1' }] })
    store = eventsReducer(store, { type: 'reset' })
    expect(lobbyEvents(store).map((e) => e.id)).toEqual(['lobby'])
    expect(Object.keys(store.byId)).toEqual(['lobby'])
    expect(Object.keys(store.places)).toEqual(['p1'])
    expect(store.remindedWhenRead).toEqual(['lobby'])
    expect(store.queries.range.status).toBe('idle')
  })

  it("drops the lobby's list and its reminders on a sign-out", () => {
    let store = loaded(emptyEventsStore(), 'lobby', [eventAt('lobby', at(0, 18), { place_id: 'p1', attending: true })])
    store = eventsReducer(store, { type: 'attendingSent', eventId: 'lobby' })
    store = eventsReducer(store, { type: 'resetAll' })
    expect(store).toEqual(emptyEventsStore())
  })

  it('keeps showing the lobby list while it reads again and after the read fails', () => {
    let store = loaded(emptyEventsStore(), 'lobby', [eventAt('a', at(0, 18))])
    store = eventsReducer(store, { type: 'loading', query: 'lobby' })
    expect(lobbyEvents(store).map((e) => e.id)).toEqual(['a'])
    store = eventsReducer(store, { type: 'failed', query: 'lobby' })
    expect(store.queries.lobby).toEqual({ status: 'failed', ids: ['a'] })
  })

  // A community card's events join the store for the detail and the reminder only.
  describe('a community card\'s events', () => {
    const page = (store: EventsStore, events: EventData[], append = false): EventsStore => eventsReducer(store, { type: 'community', events, append })

    it('are held by id without changing what the calendar, the day, the banner or the lobby list', () => {
      let store = loaded(emptyEventsStore(), 'range', [eventAt('a', at(0, 10), { attending: true })])
      store = loaded(store, 'lobby', [eventAt('l', at(0, 11))])
      const before = store
      store = page(store, [eventAt('c1', at(0, 12), { attending: true, live: true }), eventAt('c2', at(1, 9))])
      expect(Object.keys(store.byId).sort()).toEqual(['a', 'c1', 'c2', 'l'])
      expect(communityEvents(store).map((e) => e.id)).toEqual(['c1', 'c2'])
      expect(store.queries).toBe(before.queries)
      expect(store.remindedWhenRead).toBe(before.remindedWhenRead)
      expect(ids(calendarColumns(store, today, 2, now))).toEqual([['a'], []])
      expect(lobbyEvents(store).map((e) => e.id)).toEqual(['l'])
    })

    it('join the list a page at a time, each once', () => {
      let store = page(emptyEventsStore(), [eventAt('c1', at(0, 12)), eventAt('c2', at(1, 9))])
      store = page(store, [eventAt('c2', at(1, 9)), eventAt('c3', at(2, 9))], true)
      expect(communityEvents(store).map((e) => e.id)).toEqual(['c1', 'c2', 'c3'])
    })

    it('show a reminder set on one', () => {
      let store = page(emptyEventsStore(), [eventAt('c1', at(1, 12))])
      store = eventsReducer(store, { type: 'attendingShown', eventId: 'c1', attending: true })
      expect(communityEvents(store)[0].attending).toBe(true)
    })

    it('go when another card\'s first page replaces them, except those a list still shows', () => {
      const shared = eventAt('shared', at(0, 10))
      let store = loaded(emptyEventsStore(), 'range', [shared])
      store = page(store, [shared, eventAt('c1', at(0, 12))])
      store = page(store, [eventAt('d1', at(0, 13))])
      expect(Object.keys(store.byId).sort()).toEqual(['d1', 'shared'])
      expect(communityEvents(store).map((e) => e.id)).toEqual(['d1'])
    })

    it('stay when the Events page closes', () => {
      let store = loaded(emptyEventsStore(), 'range', [eventAt('a', at(0, 10))])
      store = page(store, [eventAt('c1', at(0, 12))])
      store = eventsReducer(store, { type: 'reset' })
      expect(Object.keys(store.byId)).toEqual(['c1'])
      expect(communityEvents(store).map((e) => e.id)).toEqual(['c1'])
    })
  })
})
