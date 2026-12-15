import { useId, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import {
  GeneralAddToCalendar,
  GeneralClock,
  GeneralPinOutline,
  GeneralReminderOff,
  GeneralReminderOn,
  GeneralShareOutline
} from '../../foundations'
import { Button } from '../Button/Button'
import { CloseButton } from '../CloseButton/CloseButton'
import { JumpInCTA } from '../JumpInCTA/JumpInCTA'
import { ScrollThumb } from '../ScrollThumb/ScrollThumb'
import defaultImage from '../../apps/hud/assets/events/default-image-place.webp'
import styles from './EventDetailPanel.module.css'

/** A control that follows a link (`href`), runs a handler (`onClick`), or both. */
export type EventDetailPanelAction = {
  href?: string
  onClick?: (event: MouseEvent<HTMLElement>) => void
}

/** One date the event takes place on, as the host words it. */
export type EventDetailPanelDate = {
  /** A key unique among the dates. */
  id: string
  /** The occurrence, such as "Wednesday, Aug 30 from 04:00pm to 05:00pm (UTC-3)". */
  label: string
  /** The occurrence's start as a machine-readable date, for the `time` element. */
  dateTime?: string
  /** Adds this occurrence to the calendar app. Without it the date is plain text. */
  addToCalendar?: EventDetailPanelAction
}

export type EventDetailPanelProps = {
  title: string
  image?: string | null
  /** The line above the title: the start ("Mon, JUL 24 @ 02:00pm") or, live, how long ago it began. */
  time?: string
  /** The organizer's name after "Organized by"; a control here can open the organizer's profile. */
  organizer?: ReactNode
  /** A live event offers JUMP IN in the hero in place of REMIND ME, and no add-to-calendar there. */
  live?: boolean
  /** Not in the design: marks the host draws over the picture above the time, such as a LIVE tag or friends' faces. */
  badges?: ReactNode
  description?: string | null
  /** The description's heading. */
  descriptionLabel?: string
  dates?: readonly EventDetailPanelDate[]
  /** Where the event is, such as "Fairyland (37,-4)". */
  location?: ReactNode
  /** The reminder is on: REMIND ME shows the reminder-on bell and is pressed. */
  reminded?: boolean
  /** A reminder change is in progress: REMIND ME is busy and takes no press. */
  reminding?: boolean
  /** Toggles the reminder. Without it, an upcoming event shows no REMIND ME. */
  onRemind?: () => void
  /** The hero's add-to-calendar, for the next occurrence. Upcoming events only. */
  addToCalendar?: EventDetailPanelAction
  /** Opens the host's share menu; the event's `currentTarget` is the share button, to anchor the menu. */
  onShare?: (event: MouseEvent<HTMLButtonElement>) => void
  /** Travels to the event: the hero's JUMP IN while live and the location row's JUMP IN. */
  jumpIn?: EventDetailPanelAction
  children?: ReactNode
  /** The HUD popup supplies the backdrop and Esc. The web host supplies a native dialog and its close control. */
  onClose?: () => void
}

/** A link opens the calendar app in a new tab. */
const calendarProps = ({ href, onClick }: EventDetailPanelAction) =>
  href ? ({ href, target: '_blank', onClick } as const) : ({ onClick } as const)

const jumpProps = ({ href, onClick }: EventDetailPanelAction) =>
  href ? ({ href, onClick } as const) : ({ onClick } as const)

export function EventDetailPanel({
  title,
  image,
  time,
  organizer,
  live = false,
  badges,
  description,
  descriptionLabel = "WHAT WE'LL DO",
  dates,
  location,
  reminded = false,
  reminding = false,
  onRemind,
  addToCalendar,
  onShare,
  jumpIn,
  children,
  onClose
}: EventDetailPanelProps) {
  const hud = Boolean(onClose)
  const scroller = useRef<HTMLDivElement>(null)
  const locationId = useId()
  const [imageFailed, setImageFailed] = useState(false)
  const Reminder = reminded ? GeneralReminderOn : GeneralReminderOff
  const heroCalendar = !live && addToCalendar
  return (
    <div
      className={styles.panel}
      role={hud ? 'dialog' : undefined}
      aria-modal={hud || undefined}
      aria-label={hud ? title : undefined}
      data-web={!hud || undefined}
      onClick={(e) => e.stopPropagation()}
    >
      <div ref={scroller} className={styles.scroll} role="region" aria-label="Event details" tabIndex={0}>
        <div className={styles.hero}>
          <img
            className={styles.image}
            src={imageFailed || !image ? defaultImage : image}
            alt=""
            draggable={false}
            onError={() => setImageFailed(true)}
          />
          <span className={styles.scrim} />
          <div className={styles.info}>
            {badges != null && <div className={styles.badges}>{badges}</div>}
            {time && <p className={styles.time}>{time}</p>}
            {/* The native web dialog already provides the accessible heading. */}
            <h2 className={styles.title} aria-hidden={!hud || undefined}>
              {title}
            </h2>
            {organizer != null && (
              <p className={styles.organizer}>
                Organized by <strong>{organizer}</strong>
              </p>
            )}
            <div className={styles.actions}>
              {live && jumpIn && (
                <JumpInCTA size="lg" className={styles.wide} {...jumpProps(jumpIn)} />
              )}
              {!live && onRemind && (
                <Button
                  variant="secondaryLight"
                  size="lg"
                  className={styles.wide}
                  startIcon={<Reminder aria-hidden="true" />}
                  aria-pressed={reminded}
                  aria-busy={reminding || undefined}
                  disabled={reminding}
                  onClick={onRemind}
                >
                  Remind me
                </Button>
              )}
              {heroCalendar && (
                <Button
                  variant="secondaryLight"
                  size="lg"
                  iconOnly
                  tooltip="top"
                  aria-label="Add to calendar"
                  {...calendarProps(heroCalendar)}
                >
                  <GeneralAddToCalendar aria-hidden="true" />
                </Button>
              )}
              {onShare && (
                <Button
                  variant="secondaryLight"
                  size="lg"
                  iconOnly
                  tooltip="top"
                  aria-label="Share"
                  aria-haspopup="menu"
                  onClick={(event: MouseEvent<HTMLButtonElement>) => onShare(event)}
                >
                  <GeneralShareOutline aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>
        </div>

        <div className={styles.body}>
          <section className={styles.section}>
            <h3 className={styles.label}>{descriptionLabel}</h3>
            <p className={styles.description}>{description || 'No description.'}</p>
          </section>
          {dates != null && dates.length > 0 && (
            <>
              <hr className={styles.line} />
              <div className={styles.dates}>
                <GeneralClock size={24} className={styles.clock} aria-hidden="true" />
                <ul className={styles.dateList} aria-label="Dates">
                  {dates.map((date) => {
                    const when = <time dateTime={date.dateTime}>{date.label}</time>
                    const action = date.addToCalendar
                    return (
                      <li key={date.id}>
                        {action ? (
                          action.href ? (
                            <a
                              className={styles.date}
                              href={action.href}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Add ${date.label} to calendar`}
                              onClick={action.onClick}
                            >
                              {when}
                              <GeneralAddToCalendar size={24} className={styles.dateIcon} aria-hidden="true" />
                            </a>
                          ) : (
                            <button
                              type="button"
                              className={styles.date}
                              aria-label={`Add ${date.label} to calendar`}
                              onClick={action.onClick}
                            >
                              {when}
                              <GeneralAddToCalendar size={24} className={styles.dateIcon} aria-hidden="true" />
                            </button>
                          )
                        ) : (
                          <span className={styles.date}>{when}</span>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            </>
          )}
          {location != null && (
            <>
              <hr className={styles.line} />
              <div className={styles.place}>
                <GeneralPinOutline size={22} className={styles.pin} aria-hidden="true" />
                <span id={locationId} className={styles.placeName}>
                  {location}
                </span>
                {jumpIn && (
                  <JumpInCTA size="sm" aria-describedby={locationId} {...jumpProps(jumpIn)} />
                )}
              </div>
            </>
          )}
          {children}
        </div>
      </div>

      <ScrollThumb target={scroller} tone="outline" className={styles.thumb} />
      {onClose && (
        <CloseButton
          variant="filled"
          appearance="cover"
          className={styles.close}
          aria-label="Close event detail"
          onClick={onClose}
        />
      )}
    </div>
  )
}
