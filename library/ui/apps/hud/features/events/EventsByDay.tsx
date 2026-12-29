// One day's events, in a grid of the shared day cards.

import { useRef } from 'react'
import type { EventData } from '@explorer-core/engine/protocol'
import { dayLabel } from './eventFormat'
import type { QueryStatus } from './eventsStore'
import { CalendarEventCard, eventKey, type EventCardContext } from './SharedEventCard'
import styles from './EventsByDay.module.css'
import { Button, EmptyState, EventCardSkeleton, GeneralCalendar, GeneralLeftArrow, ScrollThumb } from '@dcl/one-ui'

const SKELETON_CARDS = 10

export function EventsByDay({
  day,
  events,
  status,
  context,
  onBack,
  onNextDay,
  onRetry
}: {
  day: Date
  events: EventData[]
  status: QueryStatus
  context: EventCardContext
  onBack: () => void
  onNextDay: () => void
  onRetry: () => void
}): React.JSX.Element {
  const loaded = status === 'loaded'
  const label = dayLabel(day)
  const scroller = useRef<HTMLDivElement>(null)
  return (
    <div className={styles.byDay}>
      {/* the day's name scrolls away with its cards */}
      <div ref={scroller} className={styles.scroll}>
        <div className={styles.top}>
          <Button square="md" iconOnly variant="translucent" aria-label="Back to the calendar" onClick={onBack}>
            <GeneralLeftArrow size={24} />
          </Button>
          <h2 className={styles.counter}>{loaded ? `${label} (${events.length})` : label}</h2>
        </div>
        <div className={styles.results} aria-busy={status === 'loading'}>
          {status === 'failed' ? (
            <div className={styles.center}>
              <EmptyState variant="inline" tone="error" title="Couldn't load events" subtitle="There was an error loading events. Please try again." actions={[{ label: 'Retry', onClick: onRetry }]} />
            </div>
          ) : !loaded ? (
            <div className={styles.grid}>
              {Array.from({ length: SKELETON_CARDS }, (_, i) => (
                <EventCardSkeleton key={i} />
              ))}
            </div>
          ) : events.length === 0 ? (
            <div className={styles.center}>
              <EmptyState
                size="lg"
                iconWash
                icon={<GeneralCalendar size={48} />}
                title="No plans here yet"
                subtitle="Skip ahead and see what’s coming up next."
                actions={[{ label: 'Go to next day', onClick: onNextDay }]}
              />
            </div>
          ) : (
            <div className={styles.grid}>
              {events.map((event) => (
                <CalendarEventCard key={eventKey(event)} event={event} size="big" context={context} />
              ))}
            </div>
          )}
        </div>
      </div>
      <ScrollThumb target={scroller} className={styles.thumb} />
    </div>
  )
}
