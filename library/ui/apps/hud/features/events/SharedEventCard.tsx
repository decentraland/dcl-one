// The Events page's cards, drawn by the shared EventCard and EventBanner: a session event mapped
// onto them, with the page's reminder, calendar, share and jump-in actions.

import {
  EventBanner,
  EventCard,
  EventCardAction,
  GeneralAddToCalendar,
  GeneralReminderOff,
  GeneralReminderOn,
  GeneralShareOutline,
  JumpInCTA,
  type EventCardAttendee
} from '@dcl/one-ui'
import type { EventData, Friend } from '@explorer-core/engine/protocol'
import type { EventCommunity } from '../session/useEngineSession'
import { friendsAtEvent, openShareMenu } from './EventCard'
import { eventDayText, eventTimeText, type EventCardSize } from './eventFormat'
import type { EventActions } from './useEventActions'

export interface EventCardContext {
  friends: Friend[]
  memberOf: EventCommunity[]
  remindedWhenRead: string[]
  actions: EventActions
  onOpen: (event: EventData) => void
}

export function communityOf(event: EventData, memberOf: EventCommunity[]): EventCommunity | undefined {
  return event.community_id != null ? memberOf.find((c) => c.id === event.community_id) : undefined
}

function attendeesOf(event: EventData, friends: Friend[]): { label: string; people: EventCardAttendee[] } | undefined {
  const here = event.live ? friendsAtEvent(event, friends) : []
  if (here.length === 0) return undefined
  return { label: 'Friends here', people: here.map((f) => ({ id: f.address, name: f.name, avatarUrl: f.picture ?? '' })) }
}

function liveCount(event: EventData): { players?: number; playersLabel?: string } {
  const online = event.connected_addresses.length
  return event.live && online > 0 ? { players: online, playersLabel: `${online} here now` } : {}
}

/** A card's actions: Remind me, Add to calendar and Share while it is to come; Jump in and Share while it is live. */
function CardActions({ event, size, actions }: { event: EventData; size: EventCardSize; actions: EventActions }): React.JSX.Element {
  const big = size === 'big'
  const share = (
    <EventCardAction
      aria-label="Share"
      aria-haspopup="menu"
      icon={<GeneralShareOutline size={24} />}
      onClick={(e) => openShareMenu(e.currentTarget, event, actions)}
    />
  )
  if (event.live) {
    return (
      <>
        <JumpInCTA size={big ? 'lg' : 'sm'} label="Jump in" onClick={() => actions.jumpIn(event)} />
        {share}
      </>
    )
  }
  return (
    <>
      <EventCardAction
        aria-label="Remind me"
        aria-pressed={event.attending}
        label={big ? 'Remind me' : undefined}
        icon={event.attending ? <GeneralReminderOn size={24} /> : <GeneralReminderOff size={24} />}
        onClick={() => actions.remind(event)}
      />
      <EventCardAction aria-label="Add to calendar" icon={<GeneralAddToCalendar size={24} />} onClick={() => actions.addToCalendar(event)} />
      {share}
    </>
  )
}

/** Tells the cards of one event apart: a repeating one has a card for each date. */
export const eventKey = (event: EventData): string => `${event.id} ${event.next_start_at}`

/** One event of a calendar column (`small` or `big`) or of a day's grid (`big`). */
export function CalendarEventCard({ event, size, context }: { event: EventData; size: EventCardSize; context: EventCardContext }): React.JSX.Element {
  const common = {
    title: event.name,
    image: event.image,
    onOpen: () => context.onOpen(event),
    creator: event.user_name ? { name: event.user_name } : undefined,
    time: { label: eventTimeText(event, true) },
    live: event.live,
    ...liveCount(event),
    attendees: attendeesOf(event, context.friends),
    attendeeNames: true,
    actions: <CardActions event={event} size={size} actions={context.actions} />,
    headingLevel: 3 as const
  }
  if (size === 'small') return <EventCard {...common} variant="small" reminderSurface />
  const community = communityOf(event, context.memberOf)
  return <EventCard {...common} variant="day" community={community != null ? { name: community.name, thumbnail: community.thumbnail } : undefined} />
}

/** The highlighted events' banner, one at a time, with dots to page through them. */
export function HighlightedBanner({
  event,
  context,
  pagination,
  onShareMenu
}: {
  event: EventData
  context: EventCardContext
  pagination: { count: number; current: number; onSelect: (index: number) => void }
  /** Told when the share menu opens and closes. */
  onShareMenu?: (open: boolean) => void
}): React.JSX.Element {
  const { actions } = context
  return (
    <EventBanner
      title={event.name}
      image={event.image_vertical ?? event.image}
      onOpen={() => context.onOpen(event)}
      host={event.user_name ?? undefined}
      time={event.live ? undefined : { label: `${eventDayText(event)} · ${eventTimeText(event, true)}` }}
      live={event.live}
      {...liveCount(event)}
      attendees={attendeesOf(event, context.friends)}
      reminded={event.attending}
      onRemind={() => actions.remind(event)}
      onAddToCalendar={() => actions.addToCalendar(event)}
      onJumpIn={() => actions.jumpIn(event)}
      onShare={(e) => {
        onShareMenu?.(true)
        openShareMenu(e.currentTarget, event, actions, () => onShareMenu?.(false))
      }}
      pagination={{ ...pagination, label: 'Highlighted events', pageLabel: (page, total) => `Highlighted event ${page} of ${total}` }}
    />
  )
}
