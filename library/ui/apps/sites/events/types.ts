import type { MouseEvent } from 'react'
import type { EventCardTime } from '../../../components/EventCard/EventCard'

/** Live Now uses the large EventCard; Upcoming and the phone's day list use the small one. */
type EventCardCreator = {
  name: string
  href?: string
  avatarUrl?: string
  foundation?: boolean
}

type EventCardData = {
  id: string
  title: string
  image: string | null
  href: string
  onOpen?: (event: MouseEvent<HTMLAnchorElement>) => void
  users?: number
  usersLabel?: string
  creator?: EventCardCreator
}

type RemindControl = {
  active: boolean
  pending: boolean
  onToggle: () => void
}

type JumpIn = {
  href: string
  onJumpIn?: (event: MouseEvent<HTMLAnchorElement>) => void
}

type LiveEventCardProps = EventCardData & {
  time?: EventCardTime
  jumpIn?: JumpIn
}

/** Live Now's place when no event qualifies (Genesis Plaza): a large card without LIVE or a count. */
type LivePlaceCardProps = Omit<EventCardData, 'users' | 'usersLabel'> & {
  jumpIn?: JumpIn
}

type UpcomingEventCardProps = EventCardData & {
  time: EventCardTime
  remind?: RemindControl
  calendarHref?: string
}

type DayListCardProps = UpcomingEventCardProps & {
  live?: boolean
  jumpIn?: JumpIn
}

type ExperienceCardProps = EventCardData & {
  live: boolean
  time: EventCardTime
  remind?: RemindControl
  calendarHref?: string
  jumpIn?: JumpIn
}

type MyEventCardProps = Omit<EventCardData, 'onOpen' | 'users' | 'usersLabel'> & {
  time: EventCardTime
  status: 'pending' | 'approved' | 'rejected'
}

export type {
  EventCardCreator,
  EventCardData,
  EventCardTime,
  ExperienceCardProps,
  DayListCardProps,
  JumpIn,
  LiveEventCardProps,
  LivePlaceCardProps,
  MyEventCardProps,
  RemindControl,
  UpcomingEventCardProps
}
