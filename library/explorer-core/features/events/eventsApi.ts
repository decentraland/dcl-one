// Public events lists for the lobby and the sidebar's live counter. The Events page reads through the bridge instead.

import { serviceUrl } from '@hud-host'
import type { EventData } from '../../engine/protocol'

export const EVENTS_API = `${serviceUrl('events')}/api/events`
export const LIVE_COUNT_REFRESH_MS = 3 * 60 * 1000

export type EventsList = 'live' | 'upcoming'

export type DclEvent = Pick<EventData, 'id' | 'name' | 'x' | 'y'> & { start_at: string } & Partial<
    Pick<
      EventData,
      | 'description'
      | 'image'
      | 'server'
      | 'world'
      | 'live'
      | 'finish_at'
      | 'next_start_at'
      | 'next_finish_at'
      | 'duration'
      | 'highlighted'
      | 'total_attendees'
      | 'user_name'
      | 'connected_addresses'
    >
  >

export async function fetchEvents(list: EventsList, { signal, connected = false }: { signal?: AbortSignal; connected?: boolean } = {}): Promise<DclEvent[]> {
  const res = await fetch(`${EVENTS_API}?list=${list}${connected ? '&with_connected_users=true' : ''}`, { signal })
  if (!res.ok) {
    void res.body?.cancel()
    throw new Error(`Events service returned ${res.status}`)
  }
  const body = (await res.json()) as { ok?: boolean; data?: DclEvent[] }
  if (body.ok === false || !Array.isArray(body.data)) throw new Error('Events service returned an unexpected response')
  return body.data
}

export type EventDestination = { kind: 'world'; realm: string } | { kind: 'parcel'; x: number; y: number }

/** A world event's `server` must be a world name: the engine reads any other text as a realm address. */
export function eventDestination(e: Pick<DclEvent, 'world' | 'server' | 'x' | 'y'>): EventDestination | null {
  if (e.world) return e.server != null && /^[a-z0-9-]+(\.dcl)?\.eth$/i.test(e.server) ? { kind: 'world', realm: e.server } : null
  return Number.isFinite(e.x) && Number.isFinite(e.y) ? { kind: 'parcel', x: e.x, y: e.y } : null
}
