import { useId } from 'react'
import type {
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
  ComponentType,
  MouseEvent,
  ReactNode
} from 'react'
import {
  GeneralLive,
  GeneralPlayers,
  GeneralReminderOn,
  GeneralTime
} from '../../foundations/icons/general'
import { CardActionButton, CardActionLink } from '../CardActionButton/CardActionButton'
import { CardImage } from '../CardImage/CardImage'
import { ProfilePic } from '../ProfilePic/ProfilePic'
import { Skeleton } from '../Skeleton/Skeleton'
import { Tooltip } from '../Tooltip/Tooltip'
import styles from './EventCard.module.css'

/** The router's link, passed in so the card opens its event under any router. */
export type EventCardLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }
export type EventCardLinkComponent = ComponentType<EventCardLinkProps>

/** The credited host. `profileHref` makes the name a link to their profile. */
export type EventCardCreator = {
  name: string
  /** The host's face; the name's initial without it. */
  avatar?: string
  profileHref?: string
}

/** A start time already formatted for the viewer, and its machine-readable instant. */
export type EventCardTime = { label: string; dateTime?: string }

type EventCardPresentation =
  | {
      variant?: 'small'
      appearance?: never
      /**
       * Where a small card's cover sits: after the text (`end`, the default: the design's `size=small`)
       * or before it (`start`: `size=small-mobile`). `start-on-mobile` puts the cover before the
       * text below 768px. The text stays first in reading order for every layout.
       */
      coverPosition?: 'start' | 'end' | 'start-on-mobile'
      community?: never
    }
  | { variant: 'day'; appearance?: never; coverPosition?: never; community?: EventCardCommunity }
  | {
      variant: 'day'
      /** Use the Live Now surface without claiming that the card is an active event. */
      appearance: 'live'
      live?: false
      coverPosition?: never
      community?: EventCardCommunity
    }

/**
 * The community that hosts the event, drawn as its 36px logo over the lower left corner of a day card's
 * cover. Hovering the logo shows the name; the name is also the card's text for assistive technology.
 */
export type EventCardCommunity = { name: string; thumbnail?: string | null }

/**
 * What opens the event: a link to its page (`href`, the default), or, for a host without routes,
 * a button that calls `onOpen` (no `href`). Either covers the whole card.
 */
export type EventCardOpenProps =
  | {
      /** The event's page. The whole card is the title link's target. */
      href: string
      /** Runs on a click of the title link, before `href` is followed, e.g. to open the event in place. */
      onOpen?: (event: MouseEvent<HTMLAnchorElement>) => void
      /** Renders `href` (a router link); a plain anchor without it. */
      linkComponent?: EventCardLinkComponent
    }
  | {
      href?: undefined
      /** The title is a button over the whole card that calls this; for a host with no page to link to. */
      onOpen: (event: MouseEvent<HTMLButtonElement>) => void
      linkComponent?: never
    }

/** Someone going to the event, shown as a face beside the count. */
export type EventCardAttendee = { id: string; name: string; avatarUrl: string }

/**
 * The design's `size=web`: a recurring event's artwork alone (its text is part of the picture), 16:9
 * inside an 8px frame that takes a Cerise ring on hover. The whole card is the link.
 */
export type EventCardWebProps = {
  variant: 'web'
  /** Names the link and the artwork for assistive technology. */
  title: string
  href: string
  image: string
  onOpen?: (event: MouseEvent<HTMLAnchorElement>) => void
  priority?: boolean
  linkComponent?: EventCardLinkComponent
}

export type EventCardProps = EventCardWebProps | EventCardDetailProps

export type EventCardDetailProps = EventCardPresentation & EventCardOpenProps & {
  title: string
  image?: string | null
  /** Loads the cover eagerly, for the first card of a page. */
  priority?: boolean
  /**
   * A small card credits the host as plain text: hover folds the row away, so a link there could not
   * be reached with a pointer. The day card links the host name when `profileHref` is supplied.
   */
  creator?: EventCardCreator
  /** The word before the host's name. */
  byLabel?: string
  /**
   * The start time stays above the day card’s actions. A live small card folds it away on hover or focus.
   */
  time?: EventCardTime
  live?: boolean
  /** The LIVE badge's text. */
  liveLabel?: string
  /**
   * How many people are in the event, shown only when given: a missing count is unknown, not zero.
   */
  players?: number
  /** Names the count for assistive technology, e.g. "12 online". */
  playersLabel?: string
  /**
   * Faces of people going, beside the count: the first three, then "+N" for the rest. `label` names the
   * group for assistive technology.
   */
  attendees?: { label: string; people: readonly EventCardAttendee[] }
  /** Hovering a face shows the person's name in a tooltip (the name stays readable by assistive technology). */
  attendeeNames?: boolean
  /**
   * The caller's actions, usually `EventCardAction` and `EventCardActionLink`; a live small card takes
   * the public `JumpInCTA` (size `sm`) and a share action.
   */
  actions?: ReactNode
  /** The outcome of an action, announced to assistive technology. */
  announcement?: string
  /** Show the announcement inside the card as well. */
  showAnnouncement?: boolean
  /** The title's heading level. */
  headingLevel?: 2 | 3 | 4 | 5 | 6
  /** Fades the cover alone (an event still in review); the text keeps its contrast. */
  dimmed?: boolean
  /**
   * A small card turns to the Remind Me surface, as the day card does, while its pressed reminder action
   * is inside it. Sites Events sets it; other hosts of the small card keep the plain one.
   */
  reminderSurface?: boolean
}

function Anchor(props: EventCardLinkProps) {
  return <a {...props} />
}

/**
 * An event in a list: its cover, title, host and start time. On a device that hovers, hover or keyboard
 * focus inside the card reveals the caller's actions, which fade and slide in while the card stays in
 * place: a day card (the design's `size=large`) yields the lower part of its cover to a row of actions
 * under the time; a small card folds the host away (and a live one its start time too) and opens a row
 * of actions under the time. Titles keep to one line and end in an ellipsis. On a touch screen or a
 * narrow one the actions stay shown.
 * The title is the card's link (its hit area covers the card); the host link and the actions stay
 * separate controls above it.
 */
export function EventCard(props: EventCardProps) {
  return props.variant === 'web' ? <WebCard {...props} /> : <DetailCard {...props} />
}

function WebCard({
  title,
  href,
  image,
  onOpen,
  priority = false,
  linkComponent: Link = Anchor
}: EventCardWebProps) {
  return (
    <article className={[styles.card, styles.web].join(' ')}>
      <Link className={styles.link} href={href} onClick={onOpen} draggable={false}>
        <CardImage className={styles.webImage} src={image} alt={title} priority={priority} />
      </Link>
    </article>
  )
}

function DetailCard(props: EventCardDetailProps) {
  const {
    variant = 'small',
    appearance,
    coverPosition = 'end',
    community,
    image,
    priority = false,
    creator,
    byLabel = 'by',
    time,
    live = false,
    liveLabel = 'LIVE',
    players,
    playersLabel,
    attendees,
    attendeeNames = false,
    actions,
    announcement,
    showAnnouncement = false,
    headingLevel = 3,
    dimmed = false,
    reminderSurface = false
  } = props
  const Heading = `h${headingLevel}` as const
  // the card is an article named by its title
  const headingId = useId()
  const hasActions = actions !== undefined && actions !== null && actions !== false
  const faces = attendees?.people.length ? attendees : undefined
  const hasBadges = live || players !== undefined || faces !== undefined
  const heading = (
    <Heading id={headingId} className={variant === 'small' ? styles.smallTitle : styles.title}>
      <OpenTarget {...props} />
    </Heading>
  )
  const badges = hasBadges ? (
    <Badges
      live={live}
      liveLabel={liveLabel}
      players={players}
      playersLabel={playersLabel}
      attendees={faces}
      attendeeNames={attendeeNames}
    />
  ) : null
  const status =
    announcement !== undefined ? (
      <span
        role="status"
        className={showAnnouncement && announcement ? styles.announcement : styles.visuallyHidden}
      >
        {announcement}
      </span>
    ) : null
  if (variant === 'small')
    return (
      <article
        aria-labelledby={headingId}
        className={[
          styles.card,
          styles.small,
          coverPosition === 'start' && styles.coverStart,
          coverPosition === 'start-on-mobile' && styles.mobileCoverStart,
          live ? styles.isLive : undefined,
          reminderSurface ? styles.reminderSurface : undefined,
          hasActions ? styles.hasActions : undefined
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <div className={styles.body}>
          {heading}
          {creator ? (
            <div className={[styles.reveal, styles.hideOnHover].join(' ')}>
              <div className={styles.revealInner}>
                <p className={styles.smallBy}>
                  {byLabel} {creator.name}
                </p>
              </div>
            </div>
          ) : null}
          {time ? (
            <div
              className={[styles.reveal, live ? styles.hideOnHover : undefined]
                .filter(Boolean)
                .join(' ')}
            >
              <div className={styles.revealInner}>
                <p className={styles.smallTime}>
                  <GeneralTime size={18} aria-hidden="true" />
                  <time dateTime={time.dateTime}>{time.label}</time>
                </p>
              </div>
            </div>
          ) : null}
          {hasActions ? (
            <div className={[styles.reveal, styles.showOnHover].join(' ')}>
              <div className={styles.revealInner}>
                <div className={styles.actions}>{actions}</div>
              </div>
            </div>
          ) : null}
          {status}
        </div>
        <div className={styles.media} data-dimmed={dimmed || undefined}>
          <CardImage className={styles.cover} src={image} alt="" priority={priority} />
          {badges}
        </div>
      </article>
    )
  const showMedia = Boolean(image) || hasBadges
  const liveAppearance = live || appearance === 'live'
  return (
    <article
      aria-labelledby={headingId}
      className={[
        styles.card,
        styles[variant],
        liveAppearance ? styles.isLive : undefined,
        hasActions ? styles.hasActions : undefined
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {showMedia ? (
        <div className={styles.media} data-dimmed={dimmed || undefined}>
          {image ? (
            <CardImage className={styles.cover} src={image} alt="" priority={priority} />
          ) : (
            <span className={styles.cover} aria-hidden="true" />
          )}
          {badges}
        </div>
      ) : null}
      {showMedia && community ? <CommunityThumbnail community={community} /> : null}
      <div className={styles.body}>
        <div className={styles.heading}>
          {heading}
          {creator ? (
            <p className={styles.dayBy}>
              {byLabel}{' '}
              {creator.profileHref ? (
                <a className={styles.dayName} href={creator.profileHref}>
                  {creator.name}
                </a>
              ) : (
                creator.name
              )}
            </p>
          ) : null}
        </div>
        {time ? (
          <p className={styles.time}>
            <GeneralTime size={18} aria-hidden="true" />
            <time dateTime={time.dateTime}>{time.label}</time>
          </p>
        ) : null}
        {hasActions ? (
          <div className={[styles.reveal, styles.showOnHover].join(' ')}>
            <div className={styles.revealInner}>
              <div className={styles.actions}>{actions}</div>
            </div>
          </div>
        ) : null}
        {status}
      </div>
      {liveAppearance || hasActions ? (
        <span className={styles.decor} aria-hidden="true">
          {liveAppearance ? <GeneralLive size={80} /> : <GeneralReminderOn size={80} />}
        </span>
      ) : null}
    </article>
  )
}

/** The title's link to `href`, or with no `href` a button that calls `onOpen`. */
function OpenTarget(props: EventCardDetailProps) {
  if (props.href === undefined)
    return (
      <button type="button" className={[styles.link, styles.openButton].join(' ')} onClick={props.onOpen}>
        {props.title}
      </button>
    )
  const Link = props.linkComponent ?? Anchor
  return (
    <Link className={styles.link} href={props.href} onClick={props.onOpen}>
      {props.title}
    </Link>
  )
}

/** The hosting community's logo over the cover's lower left corner, named by the community; hovering it shows the name. */
function CommunityThumbnail({ community }: { community: EventCardCommunity }) {
  return (
    <span className={styles.community}>
      <Tooltip label={community.name} side="top" gap={4} portal keepInViewport tipClassName={styles.toast}>
        <span className={styles.communityThumb} role="img" aria-label={community.name}>
          {community.thumbnail ? <img src={community.thumbnail} alt="" loading="lazy" draggable={false} /> : null}
        </span>
      </Tooltip>
    </span>
  )
}

type BadgesProps = Pick<
  EventCardDetailProps,
  'live' | 'liveLabel' | 'players' | 'playersLabel' | 'attendees' | 'attendeeNames'
>

const SHOWN_FACES = 3

/** LIVE and the count of people over the cover. A small card shows LIVE as its glyph only. */
function Badges({ live, liveLabel, players, playersLabel, attendees, attendeeNames }: BadgesProps) {
  const more = attendees ? attendees.people.length - SHOWN_FACES : 0
  return (
    <div className={styles.badges}>
      {live ? (
        <span className={styles.live}>
          <GeneralLive className={styles.liveIcon} aria-hidden="true" />
          <span className={styles.liveLabel}>{liveLabel}</span>
        </span>
      ) : null}
      {players !== undefined ? (
        <span className={styles.players}>
          <span className={styles.dot} aria-hidden="true" />
          <GeneralPlayers size={14} aria-hidden="true" />
          <span aria-hidden={playersLabel ? true : undefined}>{players}</span>
          {playersLabel ? <span className={styles.visuallyHidden}>{playersLabel}</span> : null}
        </span>
      ) : null}
      {attendees ? (
        <span
          className={[styles.attendees, attendeeNames ? styles.namedAttendees : undefined]
            .filter(Boolean)
            .join(' ')}
          role="group"
          aria-label={attendees.label}
        >
          {attendees.people.slice(0, SHOWN_FACES).map((attendee) =>
            attendeeNames ? (
              <Tooltip
                key={attendee.id}
                label={attendee.name}
                side="top"
                gap={4}
                portal
                keepInViewport
                tipClassName={styles.toast}
              >
                <ProfilePic name={attendee.name} src={attendee.avatarUrl} size={24} />
              </Tooltip>
            ) : (
              <ProfilePic key={attendee.id} name={attendee.name} src={attendee.avatarUrl} size={24} />
            )
          )}
          {more > 0 ? <span className={styles.moreFaces}>+{more}</span> : null}
        </span>
      ) : null}
    </div>
  )
}

export type EventCardHostProps = { creator: EventCardCreator; byLabel?: string }

/** "by <host>" with the host's face or initial; also usable outside a card, e.g. in an event's detail. */
export function EventCardHost({ creator, byLabel = 'by' }: EventCardHostProps) {
  return (
    <div className={styles.creator}>
      {creator.avatar ? (
        <img className={styles.avatar} src={creator.avatar} alt="" loading="lazy" />
      ) : (
        <span className={styles.avatar} aria-hidden="true">
          {creator.name.charAt(0).toUpperCase()}
        </span>
      )}
      <p className={styles.by}>
        {byLabel}{' '}
        {creator.profileHref ? (
          <a className={styles.name} href={creator.profileHref}>
            {creator.name}
          </a>
        ) : (
          <span className={styles.name}>{creator.name}</span>
        )}
      </p>
    </div>
  )
}

export type EventCardActionProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  /** The action has no visible text, so it needs an accessible name. */
  'aria-label': string
  /** The action glyph, 24px in both card sizes. */
  icon: ReactNode
  /**
   * Visible text after the glyph, e.g. "Remind me", for a day card; a small card's actions are
   * icon-only. `aria-label` names the action either way.
   */
  label?: string
}

/**
 * An action of an EventCard, named by `aria-label`. A toggle (Remind me) passes `aria-pressed`, which
 * also tints its glyph.
 */
export function EventCardAction({
  icon,
  label,
  className,
  type = 'button',
  ...rest
}: EventCardActionProps) {
  if (!label) {
    return (
      <CardActionButton {...rest} type={type} className={[styles.action, className].filter(Boolean).join(' ')} icon={icon} />
    )
  }
  return (
    <button
      {...rest}
      type={type}
      className={[styles.action, label ? styles.labelled : undefined, className]
        .filter(Boolean)
        .join(' ')}
    >
      {icon}
      {label ? <span className={styles.actionLabel}>{label}</span> : null}
    </button>
  )
}

export type EventCardActionLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'children'> & {
  'aria-label': string
  href: string
  icon: ReactNode
}

/** An icon-only action of an EventCard that goes somewhere, e.g. Add to calendar. */
export function EventCardActionLink({ icon, className, ...rest }: EventCardActionLinkProps) {
  return (
    <CardActionLink {...rest} className={[styles.action, className].filter(Boolean).join(' ')} icon={icon} />
  )
}

export type EventCardEmptySlotProps = {
  /**
   * Makes the slot a button that creates an event: at rest it is the empty slot, and hover or keyboard focus
   * shows the plus and `createLabel` (always shown on a device that does not hover). Without it the slot is
   * a plain, decorative placeholder.
   */
  onCreate?: (event: MouseEvent<HTMLButtonElement>) => void
  /** The create slot's visible text, in capitals. */
  createLabel?: string
  /** The create slot's accessible name, when it should say more than `createLabel`, e.g. the day. */
  'aria-label'?: string
}

/**
 * The design's `size=large` slot with no event, the day card's size, that fills a short day column:
 * `state=empty` and, with `onCreate`, `state=empty-hover` (a plus and "CREATE HANGOUT").
 */
export function EventCardEmptySlot({
  onCreate,
  createLabel = 'Create hangout',
  'aria-label': ariaLabel
}: EventCardEmptySlotProps) {
  if (!onCreate) return <div className={styles.slot} aria-hidden="true" />
  return (
    <button
      type="button"
      className={[styles.slot, styles.createSlot].join(' ')}
      aria-label={ariaLabel}
      onClick={onCreate}
    >
      <span className={styles.slotContent}>
        <span className={styles.plus} aria-hidden="true" />
        <span className={styles.createLabel}>{createLabel}</span>
      </span>
    </button>
  )
}

/**
 * The design's `size=large` loading card: the day card's size, a skeleton in place of the cover and two
 * of the text. Decorative: the region that loads states its busy state (`aria-busy`).
 */
export function EventCardSkeleton() {
  return (
    <div className={styles.skeleton} aria-hidden="true">
      <Skeleton className={styles.skeletonCover} />
      <div className={styles.skeletonBody}>
        <Skeleton className={styles.skeletonTitle} />
        <Skeleton className={styles.skeletonLine} />
      </div>
    </div>
  )
}
