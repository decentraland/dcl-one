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

/** A row of the events service, as any of its lists carries it. */
export type EventRaw = Partial<EventData> & { id: string }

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

async function rows(url: string): Promise<EventData[]> {
  const answer = await signed<EventRaw[]>(url)
  if (!Array.isArray(answer)) throw new Error('events answer has no list')
  return answer.map(mapEvent)
}

/** The next dates the service gives of a repeating event, unless asked for them all, which it serves 25 events a page. */
const NEXT_DATES = 10
const ALL_DATES_PAGE = 25

async function list(msg: GetEventsRequest): Promise<EventData[]> {
  const base = await serviceBase('events')
  const events = await rows(listUrl(base, msg))
  if (msg.to == null) return events
  // an event that repeats often has more dates before `to` than those that came with it
  const to = Date.parse(msg.to)
  const repeating = events.filter((e) => e.recurrent)
  const cut = new Map(repeating.filter((e) => e.recurrent_dates.length >= NEXT_DATES && Date.parse(e.recurrent_dates[e.recurrent_dates.length - 1]) < to).map((e) => [e.id, e]))
  for (let offset = 0; cut.size > 0 && offset < repeating.length; offset += ALL_DATES_PAGE) {
    const page = await rows(`${base}/api/events?recurrent=true&with_recurrent_dates=true&limit=${ALL_DATES_PAGE}&offset=${offset}&to=${encodeURIComponent(msg.to)}`)
    for (const { id, recurrent_dates } of page) {
      const event = cut.get(id)
      if (event == null) continue
      event.recurrent_dates = recurrent_dates.filter((d) => Date.parse(d) < to)
      cut.delete(id)
    }
  }
  return events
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
