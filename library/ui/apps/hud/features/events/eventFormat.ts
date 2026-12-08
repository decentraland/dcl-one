
import type { EventData, EventPlace } from '@explorer-core/engine/protocol'
import { BASE_DOMAIN } from '@hud-host'
import { withUtm } from '@explorer-core/lib/utm'

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const two = (n: number): string => String(n).padStart(2, '0')

export function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

export function addDays(day: Date, days: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days)
}

export function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function dayKey(day: Date): string {
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`
}

function shortDay(date: Date): string {
  return `${WEEKDAYS[date.getDay()].slice(0, 3)}, ${MONTHS[date.getMonth()]} ${two(date.getDate())}`
}

function clock(date: Date): string {
  const h = date.getHours()
  return `${h % 12 === 0 ? 12 : h % 12}:${two(date.getMinutes())}${h < 12 ? 'AM' : 'PM'}`
}

function paddedClock(date: Date): string {
  const h = date.getHours()
  return `${two(h % 12 === 0 ? 12 : h % 12)}:${two(date.getMinutes())}${h < 12 ? 'am' : 'pm'}`
}

export function dayLabel(day: Date, now: Date = new Date()): string {
  const today = startOfDay(now)
  if (sameDay(day, today)) return 'Today'
  if (sameDay(day, addDays(today, 1))) return 'Tomorrow'
  return shortDay(day)
}

export type EventLinkSource = Pick<
  EventData,
  'id' | 'name' | 'description' | 'live' | 'world' | 'server' | 'x' | 'y' | 'next_start_at' | 'next_finish_at' | 'duration' | 'highlighted'
>

export function eventStart(event: Pick<EventData, 'next_start_at'>): Date | null {
  const at = event.next_start_at != null ? Date.parse(event.next_start_at) : NaN
  return Number.isNaN(at) ? null : new Date(at)
}

export function eventTimeText(event: EventData, onlyHours: boolean, now: Date = new Date()): string {
  const start = eventStart(event)
  if (start == null) return ''
  if (event.live) {
    const elapsed = now.getTime() - start.getTime()
    if (elapsed >= DAY) return `Started ${Math.trunc(elapsed / DAY)} day ago`
    if (elapsed >= HOUR) return `Started ${Math.trunc(elapsed / HOUR)} hour ago`
    return `Started ${Math.trunc(elapsed / MINUTE)} min ago`
  }
  return (onlyHours ? clock(start) : `${shortDay(start)} @ ${clock(start)}`).toUpperCase()
}

export function eventDayText(event: EventData): string {
  const start = eventStart(event)
  return start == null ? '' : shortDay(start).toUpperCase()
}

export function scheduleText(start: Date, durationMs: number): string {
  const end = new Date(start.getTime() + durationMs)
  const offset = -start.getTimezoneOffset()
  const minutes = Math.abs(offset) % 60
  const zone = `UTC${offset >= 0 ? '+' : '-'}${Math.trunc(Math.abs(offset) / 60)}${minutes > 0 ? `:${two(minutes)}` : ''}`
  return `${WEEKDAYS[start.getDay()]}, ${MONTHS[start.getMonth()]} ${two(start.getDate())} from ${paddedClock(start)} to ${paddedClock(end)} (${zone})`
}

export function scheduleDates(event: EventData): Date[] {
  const next = eventStart(event)
  if (next == null) return []
  return event.recurrent_dates
    .map((d) => new Date(d))
    .filter((d) => !Number.isNaN(d.getTime()) && d.getTime() >= next.getTime())
}

export function rangeParam(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`
}

export function calendarRange(startDay: Date, days: number): { from: string; to: string } {
  return { from: rangeParam(addDays(startDay, -1)), to: rangeParam(new Date(addDays(startDay, days).getTime() - 1000)) }
}

export function dayRange(day: Date): { from: string; to: string } {
  return { from: rangeParam(day), to: rangeParam(new Date(addDays(day, 1).getTime() - 1000)) }
}

export type EventCardSize = 'big' | 'small'

export function eventCardSize(event: EventData, reminded: boolean, inMemberCommunity: boolean): EventCardSize {
  return event.highlighted || event.live || reminded || inMemberCommunity ? 'big' : 'small'
}

export function columnOccupancy(sizes: EventCardSize[]): number {
  return sizes.reduce((sum, size) => sum + (size === 'big' ? 1 : 0.5), 0)
}
export function emptySlotCount(occupancy: number): number {
  if (occupancy <= 0.5) return 3
  if (occupancy <= 1.5) return 2
  return 1
}
export const SCROLL_ARROWS_OCCUPANCY = 1.5

const CAMPAIGN = 'utm_campaign=discover'
const out = (url: string): string => `${withUtm(url)}&${CAMPAIGN}`

export function createEventUrl(): string {
  return out(`https://${BASE_DOMAIN}/whats-on/new-event`)
}

export function eventJumpLink(event: EventLinkSource, referrer: string | null): string {
  const link = event.world ? `https://${BASE_DOMAIN}/jump/?realm=${encodeURIComponent(event.server ?? '')}` : `https://${BASE_DOMAIN}/jump/?position=${event.x},${event.y}`
  return referrer != null && referrer !== '' ? `${link}&referrer=${encodeURIComponent(referrer)}` : link
}

export function eventCopyLink(event: EventLinkSource, referrer: string | null): string {
  return event.live ? eventJumpLink(event, referrer) : `https://${BASE_DOMAIN}/whats-on/?id=${encodeURIComponent(event.id)}`
}

export function eventShareUrl(event: EventLinkSource, referrer: string | null): string {
  return out(`https://twitter.com/intent/tweet?text=${encodeURIComponent(event.name)}&hashtags=DCLPlace&url=${encodeURIComponent(eventCopyLink(event, referrer))}`)
}

const calendarStamp = (date: Date): string => `${date.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`

export function eventCalendarUrl(event: EventLinkSource, referrer: string | null, start?: Date): string | null {
  const from = start ?? eventStart(event)
  if (from == null) return null
  const finish = event.next_finish_at != null ? Date.parse(event.next_finish_at) : NaN
  const to = start != null || Number.isNaN(finish) ? new Date(from.getTime() + (event.duration ?? 0)) : new Date(finish)
  const details = `${event.description ?? ''}\n\njump in: ${eventJumpLink(event, referrer)}`
  return out(
    `https://calendar.google.com/calendar/r/eventedit?text=${encodeURIComponent(event.name)}&details=${encodeURIComponent(details)}&dates=${calendarStamp(from)}/${calendarStamp(to)}`
  )
}

export function eventPlaceText(event: EventData, place: EventPlace | undefined): string {
  if (place == null) return `${event.scene_name ?? ''} (${event.x},${event.y})`
  if (event.world) return `${place.title} (${place.world_name ?? ''})`
  return `${place.title} (${event.x},${event.y})`
}

export function eventAnalytics(event: EventLinkSource): Record<string, unknown> {
  return { event_id: event.id, event_name: event.name, event_coords: `(${event.x}, ${event.y})`, highlighted: event.highlighted }
}
