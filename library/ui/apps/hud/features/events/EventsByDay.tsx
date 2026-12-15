// One day's events, in a grid of the shared day cards.

import type { EventData } from '@explorer-core/engine/protocol'
import { dayLabel } from './eventFormat'
import type { QueryStatus } from './eventsStore'
import { CalendarEventCard, type EventCardContext } from './SharedEventCard'
import styles from './EventsByDay.module.css'
import { Button, EmptyState, EventCardSkeleton, GeneralCalendar, GeneralLeftArrow } from '@dcl/one-ui'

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
  return (
    <div className={styles.byDay}>
      <div className={styles.top}>
        <Button variant="dark" size="md" iconOnly aria-label="Back to the calendar" onClick={onBack}>
          <GeneralLeftArrow size={20} />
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
          <EmptyState
            size="lg"
            iconWash
            icon={<GeneralCalendar size={48} />}
            title="No plans here yet"
            subtitle="Skip ahead and see what’s coming up next."
            actions={[{ label: 'Go to next day', onClick: onNextDay }]}
          />
        ) : (
          <div className={styles.grid}>
            {events.map((event) => (
              <CalendarEventCard key={event.id} event={event} size="big" context={context} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
