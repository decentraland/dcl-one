import type { MouseEvent, ReactNode } from 'react'

type PlaceCardCreator = {
  name: string
  href?: string
  avatarUrl?: string
  avatarBackground?: string
  foundation?: boolean
}

type PlaceCardData = {
  id: string
  title: string
  image: string | null
  href: string
  users?: number
  usersLabel?: string
  creator?: PlaceCardCreator
  coords?: string
  rating?: number
  featured?: boolean
  live?: boolean
  liveEventName?: string
  jumpHref?: string
}

type PlaceCardLabels = { by: string; jumpIn: string; featured: string; live: string }

type PlaceCardHandlers = {
  renderActions?: (card: PlaceCardData, reached: boolean) => ReactNode
  onOpen?: (card: PlaceCardData, event: MouseEvent<HTMLAnchorElement>) => void
  onJumpIn?: (card: PlaceCardData, event: MouseEvent<HTMLAnchorElement>) => void
}

type PlaceCardSlotProps = { listItemClassName?: string } & (
  | ({ skeleton?: false; card: PlaceCardData; labels: PlaceCardLabels } & PlaceCardHandlers)
  | { skeleton: true; card?: never; labels?: never; onOpen?: never; onJumpIn?: never }
)

export type {
  PlaceCardCreator,
  PlaceCardData,
  PlaceCardHandlers,
  PlaceCardLabels,
  PlaceCardSlotProps
}
