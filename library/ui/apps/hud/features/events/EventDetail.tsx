// The event's detail, drawn by the shared EventDetailPanel over the popup's scrim: its picture,
// when and where it is, its description and every date it repeats on. Opened from a card; reads
// the event from the session, so a reminder set here shows on the card too.

import { useEffect } from 'react'
import type { EventData } from '@explorer-core/engine/protocol'
import { openPopup } from '../../design'
import { useSession } from '../session/SessionContext'
import { openShareMenu } from './EventCard'
import { eventOn, eventPlaceText, eventTimeText, scheduleDates, scheduleText } from './eventFormat'
import { useEventActions } from './useEventActions'
import styles from './EventDetail.module.css'
import { EventDetailPanel } from '@dcl/one-ui'

/** Travels to the event; false when it could not, and the detail stays open. */
export type EventJumpIn = (event: EventData) => boolean

function EventDetail({ eventId, start, onJumpIn, onClose }: { eventId: string; start: string | null; onJumpIn?: EventJumpIn; onClose: () => void }): React.JSX.Element | null {
  const { store } = useSession().events.data
  const actions = useEventActions()
  const held = store.byId[eventId]
  // the page closed under it and dropped its events
  const gone = held == null
  useEffect(() => {
    if (gone) onClose()
  }, [gone, onClose])
  if (held == null) return null
  const event = start == null ? held : eventOn(held, new Date(start))
  const place = event.place_id != null ? store.places[event.place_id] : undefined
  const jumpIn = (): void => {
    if ((onJumpIn ?? actions.jumpIn)(event)) onClose()
  }
  return (
    <div className={styles.frame} onClick={(e) => e.stopPropagation()}>
      <EventDetailPanel
        title={event.name}
        image={event.image}
        time={eventTimeText(event, false)}
        organizer={event.user_name ?? undefined}
        live={event.live}
        description={event.description}
        dates={scheduleDates(held).map((date) => ({
          id: String(date.getTime()),
          label: scheduleText(date, event.duration ?? 0),
          dateTime: date.toISOString(),
          addToCalendar: { onClick: () => actions.addToCalendar(event, date) }
        }))}
        location={eventPlaceText(event, place)}
        reminded={event.attending}
        onRemind={() => actions.remind(event)}
        addToCalendar={{ onClick: () => actions.addToCalendar(event) }}
        onShare={(e) => openShareMenu(e.currentTarget, event, actions)}
        jumpIn={{ onClick: jumpIn }}
        onClose={onClose}
      />
    </div>
  )
}

/** `start` is the date the pressed card showed, where a repeating event has a card for each. */
export function openEventDetail(eventId: string, onJumpIn?: EventJumpIn, start: string | null = null): void {
  openPopup((close) => <EventDetail eventId={eventId} start={start} onJumpIn={onJumpIn} onClose={close} />, { deep: true })
}
