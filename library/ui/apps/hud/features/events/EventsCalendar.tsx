// The calendar: a bar of day names over one column of event cards a day, with the highlighted
// events' banner in place of the last day when there are any. The bar's arrows page through the
// next CALENDAR_PAGES pages of days and wrap around at either end.

import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { EventData } from '@explorer-core/engine/protocol'
import arrowDownIcon from '../../assets/events/arrow-down.png'
import arrowUpIcon from '../../assets/events/arrow-up.png'
import { SCROLL_ARROWS_OCCUPANCY, addDays, columnOccupancy, dayLabel, emptySlotCount, eventCardSize, sameDay, startOfDay } from './eventFormat'
import { CalendarEventCard, HighlightedBanner, communityOf, eventKey, type EventCardContext } from './SharedEventCard'
import styles from './EventsCalendar.module.css'
import { Button, CalendarDate, EditorPause, EditorPlay, EmptyState, EventCardEmptySlot, EventCardSkeleton, MaskIcon, NavArrow, ScrollThumb } from '@dcl/one-ui'

export type { EventCardContext }

const SCROLL_STEP_PX = 300
export const CAROUSEL_DELAY_MS = 10_000
const SKELETON_CARDS = 3
/** How many pages of days the bar's arrows go through before they wrap around. */
export const CALENDAR_PAGES = 5

/** The page `startDay` is, counted from today's: 0 to CALENDAR_PAGES - 1. */
export function calendarPage(startDay: Date, days: number, today: Date = startOfDay(new Date())): number {
  const offset = Math.round((startOfDay(startDay).getTime() - today.getTime()) / 86_400_000)
  const page = Math.round(offset / days)
  return Math.min(Math.max(page, 0), CALENDAR_PAGES - 1)
}

function DayCell({ day, onClick }: { day: Date; onClick: () => void }): React.JSX.Element {
  return (
    <span className={styles.dayCell}>
      <CalendarDate label={dayLabel(day)} today={sameDay(day, startOfDay(new Date()))} onClick={onClick} />
    </span>
  )
}

function Column({ day, events, loading, context }: { day: Date; events: EventData[]; loading: boolean; context: EventCardContext }): React.JSX.Element {
  const scroller = useRef<HTMLDivElement>(null)
  const [edge, setEdge] = useState({ top: true, bottom: true })
  const sizes = events.map((e) => eventCardSize(e, context.remindedWhenRead.includes(e.id), communityOf(e, context.memberOf) != null))
  const occupancy = columnOccupancy(sizes)
  const keys = events.map(eventKey).join(',')

  const measure = (): void => {
    const el = scroller.current
    if (el == null) return
    const range = el.scrollHeight - el.clientHeight
    const next = { top: range <= 0 || el.scrollTop <= range * 0.01, bottom: range <= 0 || el.scrollTop >= range * 0.99 }
    setEdge((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next))
  }
  useEffect(() => {
    if (scroller.current != null) scroller.current.scrollTop = 0
    measure()
  }, [keys, loading])

  const scroll = (by: number): void => scroller.current?.scrollBy({ top: by, behavior: 'smooth' })
  const arrows = !loading && occupancy > SCROLL_ARROWS_OCCUPANCY

  return (
    <section className={styles.column} aria-label={`${dayLabel(day)} events`} aria-busy={loading}>
      <span className={styles.columnOutline} />
      {loading ? (
        <div className={styles.columnLoading}>
          {Array.from({ length: SKELETON_CARDS }, (_, i) => (
            <EventCardSkeleton key={i} />
          ))}
        </div>
      ) : (
        <>
          <div ref={scroller} className={styles.columnScroll} onScroll={measure}>
            {events.map((event, i) => (
              <CalendarEventCard key={eventKey(event)} event={event} size={sizes[i]!} context={context} />
            ))}
            {/* every column ends in a slot that creates an event; an empty or near-empty one shows more */}
            {Array.from({ length: emptySlotCount(occupancy) }, (_, i) => (
              <EventCardEmptySlot key={`empty-${i}`} createLabel="Create event" aria-label={`Create event on ${dayLabel(day)}`} onCreate={() => context.actions.createEvent(false)} />
            ))}
          </div>
          <ScrollThumb target={scroller} tone="dark" size="md" className={styles.columnThumb} />
          {arrows && !edge.top && (
            <button type="button" className={`${styles.more} ${styles.moreUp}`} aria-label="Earlier events" onClick={() => scroll(-SCROLL_STEP_PX)}>
              <MaskIcon src={arrowUpIcon} size={20} />
            </button>
          )}
          {arrows && !edge.bottom && (
            <button type="button" className={`${styles.more} ${styles.moreDown}`} aria-label="More events" onClick={() => scroll(SCROLL_STEP_PX)}>
              <MaskIcon src={arrowDownIcon} size={20} />
            </button>
          )}
        </>
      )}
    </section>
  )
}

function Carousel({ events, context }: { events: EventData[]; context: EventCardContext }): React.JSX.Element {
  const [index, setIndex] = useState(0)
  const current = Math.min(index, events.length - 1)
  const count = events.length
  // The banner holds still while the player is on it (pointer or focus) or its share menu is open, so an
  // action never lands on the next event, and stops for good with Pause.
  const [paused, setPaused] = useState(false)
  const [pointer, setPointer] = useState(false)
  const [focus, setFocus] = useState(false)
  const [menu, setMenu] = useState(false)
  const held = paused || pointer || focus || menu
  // each event stays its time, counted again from a pick or a release
  useEffect(() => {
    if (count < 2 || held) return
    const timer = setTimeout(() => setIndex((current + 1) % count), CAROUSEL_DELAY_MS)
    return () => clearTimeout(timer)
  }, [current, count, held])
  const event = events[current]!
  return (
    <section
      className={styles.carousel}
      aria-label="Highlighted events"
      onPointerEnter={() => setPointer(true)}
      onPointerLeave={() => setPointer(false)}
      onFocus={() => setFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false)
      }}
    >
      <HighlightedBanner event={event} context={context} pagination={{ count, current, onSelect: setIndex }} onShareMenu={setMenu} />
      {count > 1 && (
        <Button square="sm" iconOnly variant="translucent" className={styles.carouselPause} aria-label={paused ? 'Play highlighted events' : 'Pause highlighted events'} onClick={() => setPaused((p) => !p)}>
          {paused ? <EditorPlay size={22} /> : <EditorPause size={22} />}
        </Button>
      )}
    </section>
  )
}

export function EventsCalendar({
  startDay,
  columns,
  highlighted,
  loading,
  failed,
  arrowsLocked,
  context,
  onStartDay,
  onDay,
  onRetry
}: {
  startDay: Date
  columns: EventData[][]
  highlighted: EventData[]
  loading: boolean
  failed: boolean
  arrowsLocked: boolean
  context: EventCardContext
  onStartDay: (day: Date) => void
  onDay: (day: Date) => void
  onRetry: () => void
}): React.JSX.Element {
  const days = columns.length
  const today = startOfDay(new Date())
  // the day count changes with the highlighted events, so the page is read again from today
  const page = calendarPage(startDay, days, today)
  const toPage = (next: number): void => onStartDay(addDays(today, ((next + CALENDAR_PAGES) % CALENDAR_PAGES) * days))
  return (
    <div className={styles.calendar}>
      <div className={styles.dayBar}>
        {columns.map((_, i) => {
          const day = addDays(startDay, i)
          return <DayCell key={day.getTime()} day={day} onClick={() => onDay(day)} />
        })}
        <NavArrow direction="left" appearance="gold" className={`${styles.rangeArrow} ${styles.rangePrev}`} aria-label="Previous days" disabled={arrowsLocked} onClick={() => toPage(page - 1)} />
        <NavArrow direction="right" appearance="gold" className={`${styles.rangeArrow} ${styles.rangeNext}`} aria-label="Next days" disabled={arrowsLocked} onClick={() => toPage(page + 1)} />
      </div>
      <div className={styles.columns}>
        {failed ? (
          <div className={styles.failed} style={{ '--days': days } as CSSProperties}>
            <EmptyState variant="inline" tone="error" title="Couldn't load events" subtitle="There was an error loading events. Please try again." actions={[{ label: 'Retry', onClick: onRetry }]} />
          </div>
        ) : (
          columns.map((events, i) => <Column key={addDays(startDay, i).getTime()} day={addDays(startDay, i)} events={events} loading={loading} context={context} />)
        )}
      </div>
      {highlighted.length > 0 && <Carousel events={highlighted} context={context} />}
    </div>
  )
}
