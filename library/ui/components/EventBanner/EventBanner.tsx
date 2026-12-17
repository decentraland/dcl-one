import type { MouseEvent } from 'react'
import {
  GeneralAddToCalendar,
  GeneralLive,
  GeneralPlayers,
  GeneralReminderOff,
  GeneralReminderOn
} from '../../foundations/icons/general'
import { MenusShare } from '../../foundations/icons/menus'
import { Button } from '../Button/Button'
import { CardActionButton } from '../CardActionButton/CardActionButton'
import { CardImage } from '../CardImage/CardImage'
import type {
  EventCardAttendee,
  EventCardLinkProps,
  EventCardOpenProps,
  EventCardTime
} from '../EventCard/EventCard'
import { JumpInCTA } from '../JumpInCTA/JumpInCTA'
import { PaginationDots } from '../PaginationDots/PaginationDots'
import { ProfilePic } from '../ProfilePic/ProfilePic'
import { Tag } from '../Tag/Tag'
import { Tooltip } from '../Tooltip/Tooltip'
import styles from './EventBanner.module.css'

/** The pages of a carousel of banners: the dots under the actions. Nothing shows for one page. */
export type EventBannerPagination = {
  count: number
  /** The banner in view, counted from zero. */
  current: number
  onSelect: (page: number) => void
  /** The dots' accessible name as a group. */
  label?: string
  /** A dot's accessible name, from its page counted from one. */
  pageLabel?: (page: number, count: number) => string
}

export type EventBannerProps = EventCardOpenProps & {
  title: string
  /** The tall artwork; it fills the banner under a scrim. */
  image?: string | null
  /** Loads the artwork eagerly. */
  priority?: boolean
  /** The organizer's name, after `hostLabel`. */
  host?: string
  /** The words before the organizer's name. */
  hostLabel?: string
  /** The start of an upcoming event, shown as the date tag; a live event shows its scene tag instead. */
  time?: EventCardTime
  /** The design's `live` state: the scene tag, JUMP IN in place of the reminder and the live bar. */
  live?: boolean
  /** The LIVE badge's text. */
  liveLabel?: string
  /** How many people are in the event, shown only when given and live. */
  players?: number
  /** Names the count for assistive technology, e.g. "24 online". */
  playersLabel?: string
  /**
   * Friends at a live event: the first three faces, then "+N". Hovering a face shows the name. `label` names
   * the group for assistive technology.
   */
  attendees?: { label: string; people: readonly EventCardAttendee[] }
  /** Shows REMIND ME on an upcoming event. */
  onRemind?: (event: MouseEvent<HTMLButtonElement>) => void
  /** The reminder is on: the button turns ruby and its bell rings. */
  reminded?: boolean
  /** A reminder request is running: the button is disabled and busy. */
  reminding?: boolean
  remindLabel?: string
  /** Shows the add-to-calendar button on an upcoming event; a live event never shows it. */
  onAddToCalendar?: (event: MouseEvent<HTMLButtonElement>) => void
  addToCalendarLabel?: string
  /** Shows JUMP IN on a live event, as a button. */
  onJumpIn?: (event: MouseEvent<HTMLButtonElement>) => void
  /** Shows JUMP IN on a live event, as a link; `onJumpIn` wins when both are given. */
  jumpInHref?: string
  jumpInLabel?: string
  /** Shows the share button, in both states. */
  onShare?: (event: MouseEvent<HTMLButtonElement>) => void
  shareLabel?: string
  /**
   * Whether the share button's menu is open. Given, the button announces a menu (`aria-haspopup`,
   * `aria-expanded`); leave it out for a share that does not open one.
   */
  shareMenuOpen?: boolean
  pagination?: EventBannerPagination
  /** The title's heading level. */
  headingLevel?: 2 | 3 | 4 | 5 | 6
}

const SHOWN_FACES = 3

function Anchor(props: EventCardLinkProps) {
  return <a {...props} />
}

/**
 * The design's `event-banner`: the highlighted event beside the calendar, as tall as its container. Its
 * artwork fills it under a scrim; at the bottom, the scene tag (LIVE, the count and friends' faces) or the
 * date tag, the title, the organizer, the actions and the pagination dots. Upcoming, the actions are
 * REMIND ME, add to calendar and share; live, JUMP IN and share, with a 5px live bar on the leading edge.
 * The title is the banner's link or button; it covers the banner, and the actions sit above it.
 */
export function EventBanner(props: EventBannerProps) {
  const {
    image,
    priority = false,
    host,
    hostLabel = 'Organized by',
    time,
    live = false,
    liveLabel = 'LIVE',
    players,
    playersLabel,
    attendees,
    onRemind,
    reminded = false,
    reminding = false,
    remindLabel = 'Remind me',
    onAddToCalendar,
    addToCalendarLabel = 'Add to calendar',
    onJumpIn,
    jumpInHref,
    jumpInLabel = 'Jump in',
    onShare,
    shareLabel = 'Share',
    shareMenuOpen,
    pagination,
    headingLevel = 3
  } = props
  const Heading = `h${headingLevel}` as const
  const faces = attendees?.people.length ? attendees : undefined
  const more = faces ? faces.people.length - SHOWN_FACES : 0
  const Reminder = reminded ? GeneralReminderOn : GeneralReminderOff
  const jumpIn = live && (onJumpIn || jumpInHref !== undefined)
  const remind = !live && onRemind
  const calendar = !live && onAddToCalendar
  const hasActions = jumpIn || remind || calendar || onShare
  return (
    <article className={styles.root} data-live={live || undefined}>
      <CardImage className={styles.image} src={image} alt="" priority={priority} />
      <span className={styles.scrim} aria-hidden="true" />
      <div className={styles.content}>
        <div className={styles.info}>
          {live ? (
            <div className={styles.sceneTag}>
              <span className={styles.live}>
                <GeneralLive className={styles.liveIcon} aria-hidden="true" />
                {liveLabel}
              </span>
              {players !== undefined ? (
                <span className={styles.players}>
                  <span className={styles.dot} aria-hidden="true" />
                  <GeneralPlayers className={styles.playersIcon} aria-hidden="true" />
                  <span aria-hidden={playersLabel ? true : undefined}>{players}</span>
                  {playersLabel ? <span className={styles.visuallyHidden}>{playersLabel}</span> : null}
                </span>
              ) : null}
              {faces ? (
                <span className={styles.faces} role="group" aria-label={faces.label}>
                  {faces.people.slice(0, SHOWN_FACES).map((person) => (
                    <Tooltip
                      key={person.id}
                      label={person.name}
                      side="top"
                      gap={4}
                      portal
                      keepInViewport
                      tipClassName={styles.toast}
                    >
                      <ProfilePic name={person.name} src={person.avatarUrl} size={24} />
                    </Tooltip>
                  ))}
                  {more > 0 ? <span className={styles.moreFaces}>+{more}</span> : null}
                </span>
              ) : null}
            </div>
          ) : time ? (
            <Tag
              variant="label"
              container="light"
              icon={<GeneralAddToCalendar aria-hidden="true" />}
              className={styles.date}
            >
              <time dateTime={time.dateTime}>{time.label}</time>
            </Tag>
          ) : null}
          <Heading className={styles.title}>
            <OpenTarget {...props} />
          </Heading>
          {host ? (
            <p className={styles.host}>
              {hostLabel} <strong className={styles.hostName}>{host}</strong>
            </p>
          ) : null}
          {hasActions ? (
            <div className={styles.actions}>
              {remind ? (
                <Button
                  variant={reminded ? 'primary' : 'secondary'}
                  size="lg"
                  className={[styles.fill, styles.remind].join(' ')}
                  startIcon={<Reminder aria-hidden="true" />}
                  aria-pressed={reminded}
                  aria-busy={reminding || undefined}
                  disabled={reminding}
                  onClick={remind}
                >
                  {remindLabel}
                </Button>
              ) : null}
              {jumpIn ? (
                onJumpIn ? (
                  <JumpInCTA size="lg" className={styles.fill} label={jumpInLabel} onClick={onJumpIn} />
                ) : (
                  <JumpInCTA
                    size="lg"
                    className={styles.fill}
                    label={jumpInLabel}
                    href={jumpInHref ?? ''}
                  />
                )
              ) : null}
              {calendar ? (
                <CardActionButton
                  appearance="toggle"
                  size="lg"
                  aria-label={addToCalendarLabel}
                  onClick={calendar}
                  icon={<GeneralAddToCalendar aria-hidden="true" />}
                />
              ) : null}
              {onShare ? (
                <CardActionButton
                  appearance="toggle"
                  size="lg"
                  aria-label={shareLabel}
                  aria-haspopup={shareMenuOpen === undefined ? undefined : 'menu'}
                  aria-expanded={shareMenuOpen}
                  onClick={onShare}
                  icon={<MenusShare aria-hidden="true" />}
                />
              ) : null}
            </div>
          ) : null}
        </div>
        {pagination && pagination.count > 1 ? (
          <PaginationDots
            appearance="lobby"
            className={styles.dots}
            count={pagination.count}
            current={pagination.current}
            onSelect={pagination.onSelect}
            label={pagination.label}
            pageLabel={pagination.pageLabel}
          />
        ) : null}
      </div>
    </article>
  )
}

/** The title's link to `href`, or with no `href` a button that calls `onOpen`. */
function OpenTarget(props: EventBannerProps) {
  if (props.href === undefined)
    return (
      <button type="button" className={[styles.link, styles.openButton].join(' ')} onClick={props.onOpen}>
        <span className={styles.openButtonText}>{props.title}</span>
      </button>
    )
  const Link = props.linkComponent ?? Anchor
  return (
    <Link className={styles.link} href={props.href} onClick={props.onOpen}>
      {props.title}
    </Link>
  )
}
