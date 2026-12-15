// The HUD's own event pieces that the shared cards do not draw: the picture with its fallback, the
// share menu, the action buttons and the open button a community's event row uses, and the friends
// at a live event. The Events page draws its cards with the shared EventCard (SharedEventCard.tsx).

import { Button, CardActionButton, MaskIcon, Skeleton } from '@dcl/one-ui'
import { useState, type CSSProperties } from 'react'
import { ContextMenu, openPopup } from '../../design'
import type { EventData, Friend } from '@explorer-core/engine/protocol'
import calendarAddIcon from '../../assets/events/add-to-calendar-icn.png'
import defaultImage from '../../assets/events/default-image-place.webp'
import jumpInIcon from '../../assets/events/jump-in-outline.png'
import linkIcon from '../../assets/events/link-icn.png'
import reminderOffIcon from '../../assets/events/reminder-off.png'
import reminderOnIcon from '../../assets/events/reminder-on.png'
import shareIcon from '../../assets/events/share-icn.png'
import xIcon from '../../assets/events/x-icn.png'
import type { EventLinkSource } from './eventFormat'
import type { EventActions } from './useEventActions'
import styles from './EventCard.module.css'


export function friendsAtEvent(event: Pick<EventData, 'connected_addresses'>, friends: Friend[]): Friend[] {
  if (event.connected_addresses.length === 0 || friends.length === 0) return []
  const here = new Set(event.connected_addresses.map((a) => a.toLowerCase()))
  return friends.filter((f) => here.has(f.address.toLowerCase()))
}



/** The event's picture over a loading sweep; the place art when it has none or it fails. */
export function EventImage({ src, className = '' }: { src: string | null; className?: string }): React.JSX.Element {
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading')
  const [shown, setShown] = useState(src)
  if (shown !== src) {
    setShown(src)
    setState('loading')
  }
  const failed = src == null || src === '' || state === 'failed'
  return (
    <span className={`${styles.image} ${className}`.trim()}>
      {!failed && state === 'loading' && <Skeleton tone="band" className={styles.imageLoading} />}
      <img
        className={`${styles.imageArt} ${state === 'loaded' || failed ? styles.imageShown : ''}`.trim()}
        src={failed ? defaultImage : src}
        alt=""
        draggable={false}
        onLoad={() => setState((s) => (s === 'failed' ? s : 'loaded'))}
        onError={() => setState('failed')}
      />
    </span>
  )
}

/** The Share button's menu, beside `anchor`. The card (an `article`) it is in keeps its hovered look while the menu is open. */
export function openShareMenu(anchor: HTMLElement, event: EventLinkSource, actions: Pick<EventActions, 'shareOnX' | 'copyLink'>): void {
  const rect = anchor.getBoundingClientRect()
  // the menu's layer takes the pointer from the card: the card keeps its hovered look meanwhile
  const card = anchor.closest('article')
  card?.setAttribute('data-menu-open', '')
  openPopup(
    (dismiss) => (
      <div className={styles.shareMenu} style={{ '--menu-left': `${rect.right}px`, '--menu-top': `${rect.top}px` } as CSSProperties} onClick={(e) => e.stopPropagation()}>
        <ContextMenu
          items={[
            {
              label: 'Share on X',
              icon: <MaskIcon src={xIcon} size={18} />,
              onClick: () => {
                dismiss()
                actions.shareOnX(event)
              }
            },
            {
              label: 'Copy link',
              icon: <MaskIcon src={linkIcon} size={18} />,
              onClick: () => {
                dismiss()
                actions.copyLink(event)
              }
            }
          ]}
        />
      </div>
    ),
    { dim: false, onClose: () => card?.removeAttribute('data-menu-open') }
  )
}

type ActionsSize = 'small' | 'large'

export function EventActionButtons({
  event,
  actions,
  size,
  remindLabel = false,
  variant = 'card',
  className = ''
}: {
  event: EventData
  actions: EventActions
  size: ActionsSize
  remindLabel?: boolean
  /** `detail` sits over the detail's picture: its own fill, and a reminder of a set width. `row` has no calendar
   *  button. */
  variant?: 'card' | 'detail' | 'row'
  className?: string
}): React.JSX.Element {
  const radius = size === 'small' ? 'button' : 'md'
  const icon = 24
  const actionSize = size === 'small' ? 'sm' : 'lg'
  // The event card's design nests a 24px glyph in its 32px small actions too.
  const actionIconSize = 24
  const tone = variant === 'detail' ? 'veil' : 'faint'
  const remind = variant === 'detail' ? styles.remindDetail : variant === 'row' ? styles.remindRow : styles.remindWide
  const jumpInClass = variant === 'detail' ? styles.jumpInDetail : variant === 'row' ? styles.jumpInRow : styles.jumpIn
  return (
    <span className={`${styles.actions} ${size === 'small' ? styles.actionsSmall : styles.actionsLarge} ${className}`.trim()}>
      {!event.live && !remindLabel && (
        <CardActionButton
          appearance="toggle"
          size={actionSize} iconSize={actionIconSize}
          aria-label="Remind me"
          aria-pressed={event.attending}
          aria-busy={actions.reminding(event)}
          disabled={actions.reminding(event)}
          onClick={() => actions.remind(event)}
          icon={<MaskIcon src={reminderOffIcon} size={actionIconSize} />}
          pressedIcon={<MaskIcon src={reminderOnIcon} size={actionIconSize} />}
        />
      )}
      {!event.live && remindLabel && (
        <Button appearance="hud" size="bare"
          radius={radius}
          variant={tone}
          className={`${remind} ${styles.remind}`}
          aria-label="Remind me"
          aria-pressed={event.attending}
          aria-busy={actions.reminding(event)}
          disabled={actions.reminding(event)}
          onClick={() => actions.remind(event)}
        >
          <MaskIcon src={event.attending ? reminderOnIcon : reminderOffIcon} size={icon} />
          <span>REMIND ME</span>
        </Button>
      )}
      {!event.live && variant !== 'row' && (
        <CardActionButton appearance="toggle" size={actionSize} iconSize={actionIconSize} aria-label="Add to calendar" onClick={() => actions.addToCalendar(event)} icon={<MaskIcon src={calendarAddIcon} size={actionIconSize} />} />
      )}
      {event.live && (
        <Button appearance="hud" size="bare" radius={radius} variant="primary" className={jumpInClass} onClick={() => actions.jumpIn(event)}>
          <span>JUMP IN</span>
          <MaskIcon src={jumpInIcon} size={24} />
        </Button>
      )}
      <CardActionButton appearance="toggle" size={actionSize} iconSize={actionIconSize} aria-label="Share" aria-haspopup="menu" onClick={(e) => openShareMenu(e.currentTarget, event, actions)} icon={<MaskIcon src={shareIcon} size={actionIconSize} />} />
    </span>
  )
}

/** The press that opens an event's detail, over its whole card or row; it draws no fill of its own. */
export function OpenButton({ event, onOpen, className = '' }: { event: EventData; onOpen: () => void; className?: string }): React.JSX.Element {
  return <button type="button" className={`${styles.open} ${className}`.trim()} aria-label={`Event: ${event.name}`} onClick={onOpen} />
}

