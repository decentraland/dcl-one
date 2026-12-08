import { DEFAULT_REALM, siteUrl } from '@hud-host'
import type { DiscoverPlace } from '../places/placesApi'
import type { EventData } from '../../engine/protocol'
import { parseParcel } from './mapCoords'

/** A link opening Decentraland at a parcel, or in a World when `realm` names one; carries the sharer's address when known. */
export function jumpInLink(x: number, y: number, referrer: string | undefined, realm?: string): string {
  const world = realm != null && realm !== DEFAULT_REALM ? `realm=${encodeURIComponent(realm)}&` : ''
  const link = siteUrl(`/jump/?${world}position=${x},${y}`)
  return referrer != null && referrer !== '' ? `${link}&referrer=${referrer}` : link
}

const X_POST = 'https://twitter.com/intent/tweet'
const HASHTAG = 'DCLPlace'

function postOnX(text: string, link: string): string {
  return `${X_POST}?text=${encodeURIComponent(text)}&hashtags=${HASHTAG}&url=${encodeURIComponent(link)}`
}

export interface ShareLinks {
  copy: string
  x: string
}

export function placeShareLinks(place: DiscoverPlace, referrer: string | undefined): ShareLinks {
  const base = parseParcel(place.base_position) ?? { x: 0, y: 0 }
  const copy = jumpInLink(base.x, base.y, referrer)
  return { copy, x: postOnX(`Check out ${place.title}, a cool place I found in Decentraland!`, copy) }
}

export function eventShareLinks(event: EventData, referrer: string | undefined): ShareLinks {
  const copy = event.live === true ? jumpInLink(event.x, event.y, referrer) : siteUrl(`/whats-on/?id=${encodeURIComponent(event.id)}`)
  return { copy, x: postOnX(event.name, copy) }
}

const calendarStamp = (date: Date): string => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')

export function calendarLink(event: EventData, startAt: Date, referrer: string | undefined): string {
  const next = Date.parse(event.next_start_at ?? event.start_at ?? '')
  const finish = Date.parse(event.next_finish_at ?? event.finish_at ?? event.start_at ?? '')
  const duration = Number.isFinite(next) && Number.isFinite(finish) ? Math.max(0, finish - next) : 0
  const endAt = new Date(startAt.getTime() + duration)
  const details = `jump in: ${jumpInLink(event.x, event.y, referrer)}`
  return (
    'https://www.google.com/calendar/event?action=TEMPLATE' +
    `&text=${encodeURIComponent(event.name)}` +
    `&dates=${calendarStamp(startAt)}/${calendarStamp(endAt)}` +
    `&details=${encodeURIComponent(details)}`
  )
}

export function eventSchedule(event: EventData, now: number = Date.now()): string {
  const start = Date.parse(event.start_at ?? '')
  if (!Number.isFinite(start)) return ''
  if (event.live !== true) return new Date(start).toUTCString()
  const elapsed = now - start
  const days = elapsed / 86_400_000
  const hours = elapsed / 3_600_000
  if (days >= 1) return `Event started ${Math.trunc(days)} day ago`
  if (hours >= 1) return `Event started ${Math.trunc(hours)} hour ago`
  return `Event started ${Math.trunc(elapsed / 60_000)} min ago`
}

export function upcomingDates(event: EventData): Date[] {
  const next = Date.parse(event.next_start_at ?? '')
  const out: Date[] = []
  for (const raw of event.recurrent_dates ?? []) {
    const time = Date.parse(raw)
    if (!Number.isFinite(time)) continue
    if (Number.isFinite(next) && time < next) continue
    out.push(new Date(time))
  }
  return out
}
