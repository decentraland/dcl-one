// Events: the lists the Events page and the map show, the user's reminder on an event, and the
// places events are held at.
//   from: the events service via BevyApi.kernelFetch. The reads are signed so each event says
//         whether the signed-in user asked to be reminded (`attending`), and carry who is at
//         the event now (`with_connected_users`).
//       + the places service for an event's place (POST /api/destinations with the ids).
import { serviceBase, signed } from '../http'
import { destinationsByIds } from '../destinations'
import type { Ctx } from '../bridge'
import type { EventData, EventPlace, GetEventsRequest } from '@explorer-core/engine/protocol'

/** The rule a repeating event follows. A mask, a position or a count of 0 is none. */
type RepeatRule = {
  recurrent_frequency?: string | null
  recurrent_interval?: number | null
  recurrent_until?: string | null
  recurrent_count?: number | null
  recurrent_weekday_mask?: number | null
  recurrent_month_mask?: number | null
  recurrent_setpos?: number | null
  recurrent_monthday?: number | null
}

/** A row of the events service, as any of its lists carries it. */
export type EventRaw = Partial<EventData> & RepeatRule & { id: string }

export function mapEvent(e: EventRaw): EventData {
  return {
    id: e.id,
    name: e.name ?? '',
    description: e.description ?? null,
    image: e.image ?? null,
    image_vertical: e.image_vertical ?? null,
    start_at: e.start_at ?? null,
    finish_at: e.finish_at ?? null,
    next_start_at: e.next_start_at ?? null,
    next_finish_at: e.next_finish_at ?? null,
    duration: e.duration ?? null,
    x: e.x ?? 0,
    y: e.y ?? 0,
    server: e.server ?? null,
    world: e.world === true,
    user_name: e.user_name ?? null,
    scene_name: e.scene_name ?? null,
    highlighted: e.highlighted === true,
    live: e.live === true,
    attending: e.attending === true,
    total_attendees: e.total_attendees ?? 0,
    recurrent: e.recurrent === true,
    recurrent_dates: Array.isArray(e.recurrent_dates) ? e.recurrent_dates : [],
    connected_addresses: Array.isArray(e.connected_addresses) ? e.connected_addresses : [],
    community_id: e.community_id ?? null,
    place_id: e.place_id ?? null,
    coordinates: Array.isArray(e.coordinates) && e.coordinates.length === 2 ? e.coordinates : null
  }
}

function listUrl(base: string, msg: GetEventsRequest): string {
  const params: string[] = []
  if (msg.limit != null) params.push(`limit=${msg.limit}`)
  if (msg.offset != null) params.push(`offset=${msg.offset}`)
  if (msg.list != null) params.push(`list=${msg.list}`)
  for (const p of msg.positions ?? []) params.push(`positions[]=${p.x},${p.y}`)
  if (msg.from != null) params.push(`from=${encodeURIComponent(msg.from)}`)
  if (msg.to != null) params.push(`to=${encodeURIComponent(msg.to)}`)
  params.push('with_connected_users=true')
  return `${base}/api/events?${params.join('&')}`
}

/** The most dates the service gives of a repeating event. */
const NEXT_DATES = 10
const DAY_MS = 24 * 60 * 60 * 1000

/** The dates before `to` of a daily or weekly rule, from its start, as the events service expands it: in UTC, with
 *  weeks from Monday. None for another rule. */
function ruleDates(e: EventRaw, to: number): number[] {
  const weekly = e.recurrent_frequency === 'WEEKLY'
  if ((!weekly && e.recurrent_frequency !== 'DAILY') || e.start_at == null || (e.recurrent_until == null && !e.recurrent_count)) return []
  if (e.recurrent_month_mask || e.recurrent_setpos || e.recurrent_monthday) return []
  const start = Date.parse(e.start_at)
  const weekday = new Date(start).getUTCDay()
  const weekdays = e.recurrent_weekday_mask || (weekly ? 1 << weekday : 127)
  const interval = Math.max(1, e.recurrent_interval ?? 1)
  // `until` can be a date itself
  const end = e.recurrent_until == null ? to : Math.min(to, Date.parse(e.recurrent_until) + 1)
  const dates: number[] = []
  for (let day = 0; start + day * DAY_MS < end && dates.length < (e.recurrent_count || Infinity); day++) {
    const turn = weekly ? Math.floor((day + ((weekday + 6) % 7)) / 7) : day
    if (turn % interval === 0 && weekdays & (1 << (weekday + day) % 7)) dates.push(start + day * DAY_MS)
  }
  return dates
}

async function list(msg: GetEventsRequest): Promise<EventData[]> {
  const rows = await signed<EventRaw[]>(listUrl(await serviceBase('events'), msg))
  if (!Array.isArray(rows)) throw new Error('events answer has no list')
  const to = Date.parse(msg.to ?? '')
  return rows.map((row) => {
    const event = mapEvent(row)
    const dates = event.recurrent_dates
    const last = Date.parse(dates[dates.length - 1] ?? '')
    // the service stopped at its limit before `to`: the rule gives the rest
    if (dates.length < NEXT_DATES || !(last < to)) return event
    const later = ruleDates(row, to).filter((d) => d > last)
    return { ...event, recurrent_dates: [...dates, ...later.map((d) => new Date(d).toISOString())] }
  })
}

async function setAttending(eventId: string, attending: boolean): Promise<void> {
  const url = `${await serviceBase('events')}/api/events/${encodeURIComponent(eventId)}/attendees`
  await signed(url, attending ? 'POST' : 'DELETE')
}

async function places(ids: string[]): Promise<EventPlace[]> {
  const rows = await destinationsByIds(`${await serviceBase('places')}/api/destinations`, ids)
  return rows.map((p) => ({ id: p.id, title: p.title ?? '', world_name: p.world_name ?? null, base_position: p.base_position ?? null }))
}

// Every request is answered, a failed one with `failed`, so the page leaves its loading state.
export function registerEvents(ctx: Ctx): void {
  ctx.on('getEvents', async (msg) => {
    try {
      ctx.send({ kind: 'events', request: msg.request, events: await list(msg) })
    } catch (e) {
      console.error('[events] list failed', e)
      ctx.send({ kind: 'events', request: msg.request, events: [], failed: true })
    }
  })
  ctx.on('setEventAttending', async (msg) => {
    try {
      await setAttending(msg.eventId, msg.attending)
      ctx.send({ kind: 'eventAttending', eventId: msg.eventId, attending: msg.attending })
    } catch (e) {
      console.error('[events] reminder change failed', e)
      ctx.send({ kind: 'eventAttending', eventId: msg.eventId, attending: msg.attending, failed: true })
    }
  })
  ctx.on('getEventPlaces', async (msg) => {
    try {
      ctx.send({ kind: 'eventPlaces', request: msg.request, places: msg.placeIds.length > 0 ? await places(msg.placeIds) : [] })
    } catch (e) {
      console.error('[events] places failed', e)
      ctx.send({ kind: 'eventPlaces', request: msg.request, places: [], failed: true })
    }
  })
}
