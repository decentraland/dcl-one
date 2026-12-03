import { PlaceCard } from '@dcl/one-ui'
import dclLogo from '../../assets/dcl-logo.svg'
import type { PlaceCardSlotProps } from './types'

function PlaceCardSlot(props: PlaceCardSlotProps) {
  if (props.skeleton) {
    return (
      <li aria-hidden="true">
        <PlaceCard loading />
      </li>
    )
  }

  const { card, labels, onOpen, onJumpIn } = props
  const creator = card.creator
  return (
    <li>
      <PlaceCard
        title={card.title}
        titleHeading="h3"
        href={card.href}
        jumpHref={card.jumpHref}
        jumpLabel={labels.jumpIn}
        jumpAccessibleLabel={`${labels.jumpIn}: ${card.title}`}
        onOpen={onOpen && ((event) => onOpen(card, event))}
        onJumpIn={onJumpIn && ((event) => onJumpIn(card, event))}
        image={card.image ?? undefined}
        players={card.users}
        playersLabel={card.usersLabel}
        live={card.live}
        liveEventName={card.liveEventName}
        liveLabel={labels.live}
        featured={card.featured}
        featuredLabel={labels.featured}
        coords={card.coords}
        byLabel={labels.by}
        creator={
          creator && {
            name: creator.name,
            profileHref: creator.href,
            avatar: creator.foundation ? dclLogo : creator.avatarUrl,
            avatarBackground: creator.avatarBackground,
            fallbackInitial: true
          }
        }
      />
    </li>
  )
}

export { PlaceCardSlot }
export type { PlaceCardSlotProps }
