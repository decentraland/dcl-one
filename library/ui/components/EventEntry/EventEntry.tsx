import { useState, type ReactNode } from 'react'
import {
  NotificationsDefault,
  NotificationsEventCancelled,
  NotificationsEventOneHour,
  NotificationsEventStarted
} from '../../foundations/icons/notifications'
import { GeneralCalendar, GeneralLive } from '../../foundations/icons/general'
import { notificationIcon } from './notificationIcon'
import { CloseButton } from '../CloseButton/CloseButton'
import styles from './EventEntry.module.css'

const eventIcons = {
  events_started: NotificationsEventStarted,
  events_starts_soon: NotificationsEventOneHour,
  event_approved: NotificationsEventStarted,
  event_created: NotificationsDefault,
  event_deleted: NotificationsEventCancelled,
  event_rejected: NotificationsEventCancelled,
  event_ended: NotificationsDefault
}

type EventNotificationType = keyof typeof eventIcons

export function eventEntryBadge(type: string | undefined) {
  if (type === undefined || !Object.hasOwn(eventIcons, type)) return undefined
  const Icon = eventIcons[type as EventNotificationType]
  return <Icon size={22} />
}

/**
 * The type badge of any notification, for a host that draws every type as an entry (the Explorer toast): an event's
 * badge from `eventEntryBadge`, the stream mark for a community voice stream, and the type icon otherwise.
 */
export function notificationEntryBadge(type: string | undefined) {
  const eventBadge = eventEntryBadge(type)
  if (eventBadge) return eventBadge
  if (type === 'community_voice_chat_started')
    return (
      <span className={styles.streamBadge}>
        <GeneralLive size={14} />
      </span>
    )
  const Icon = notificationIcon(type)
  return <Icon size={22} />
}

type ActionContent = { className: string | undefined; children: ReactNode }
type RenderLink = (content: ActionContent) => ReactNode

type EntryContent = {
  badge?: ReactNode
  title: string
  description?: string | undefined
  time: string
  image?: string | undefined
  /** `contain` shows the whole image inside the thumbnail, for a type's default picture. Defaults to `cover`. */
  imageFit?: 'cover' | 'contain'
  /** A picture of the host's own that fills the 50px slot, such as a type icon, in place of the thumbnail and badge. */
  media?: ReactNode
  className?: string
}

export type EventEntryProps = EntryContent &
  (
    | { variant: 'web'; unread: boolean; renderLink?: RenderLink | undefined }
    | { variant?: 'explorer'; unread: boolean }
    | { variant: 'floating'; onOpen: () => void; onDismiss: () => void; openLabel: string }
  )

function Thumbnail({ image, fit }: { image?: string | undefined; fit?: 'cover' | 'contain' | undefined }) {
  const [failed, setFailed] = useState(false)
  return image && !failed ? (
    <img
      src={image}
      alt=""
      data-fit={fit === 'contain' ? 'contain' : undefined}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  ) : (
    <GeneralCalendar size={24} className={styles.thumbnailFallback} />
  )
}

/** Presents notifications while the host owns links, read state and dismissal. */
export function EventEntry(props: EventEntryProps) {
  const { badge, title, description, time, image, imageFit, media, className } = props
  const variant = props.variant ?? 'explorer'
  const unread = props.variant !== 'floating' && props.unread
  const body = (
    <>
      <span className={styles.media} aria-hidden="true">
        {media ?? (
          <>
            <span className={styles.thumbnail}>
              <Thumbnail key={image} image={image} fit={imageFit} />
            </span>
            {badge && <span className={styles.badge}>{badge}</span>}
          </>
        )}
      </span>
      <span className={styles.copy}>
        <strong className={styles.title}>{title}</strong>
        {description && <span className={styles.description}>{description}</span>}
        <small className={styles.time}>{time}</small>
      </span>
      {unread && <span className={styles.unread} role="img" aria-label="Unread" />}
    </>
  )
  return (
    <div className={[styles.root, className].filter(Boolean).join(' ')} data-event-entry={variant}>
      {props.variant === 'floating' ? (
        <>
          <button
            className={styles.row}
            type="button"
            aria-label={props.openLabel}
            onClick={props.onOpen}
          >
            {body}
          </button>
          <CloseButton
            variant="plain"
            className={styles.close}
            aria-label="Dismiss notification"
            onClick={props.onDismiss}
          />
        </>
      ) : props.variant === 'web' && props.renderLink ? (
        props.renderLink({ className: styles.row, children: body })
      ) : (
        <div className={styles.row}>{body}</div>
      )}
    </div>
  )
}
