import { useCallback, useEffect, useId, useRef, type ComponentType } from 'react'
import { EventEntry, eventEntryBadge } from '../../../components/EventEntry/EventEntry'
import { NotificationsPanel } from '../../../components/NotificationsPanel/NotificationsPanel'
import { useMobileDialogMotion } from '../../../components/Modal/useMobileDialogMotion'
import { Button } from '../../../components/Button/Button'
import { GeneralCheck } from '../../../foundations/icons'
import { CloseButton } from '../../../components/CloseButton/CloseButton'
import type { NavBarLinkProps } from '../../../components/NavBar/NavBar'
import styles from './SitesNotificationsDialog.module.css'

import emptyBell from '../../../assets/notifications-empty.webp'
import defaultThumbnail from '../assets/dcl-logo.svg'
import { notificationIcon } from './notification-media'

export { notificationMedia } from './notification-media'

// Figma's viewport=mobile layout: the popover fills the screen under the bar below this width.
const PHONE = '(max-width: 767px)'

type Row = {
  type?: string
  eventImage?: string | undefined
  id: string
  title: string
  description: string
  href?: string | undefined
  image?: string | undefined
  standalone?: boolean
  time: string
  unread: boolean
}
export default function SitesNotificationsDialog({
  onClose,
  onRetry,
  onMarkRead,
  markingRead,
  readFailed,
  pageLimit,
  presentation = 'modal',
  state,
  rows,
  Link
}: {
  onClose: () => void
  onRetry?: () => void
  onMarkRead?: ((ids: string[]) => void) | undefined
  markingRead?: boolean
  readFailed?: boolean
  pageLimit?: number
  presentation?: 'modal' | 'popover'
  state: 'loading' | 'error' | 'ready'
  rows: Row[]
  Link: ComponentType<NavBarLinkProps>
}) {
  const atLimit = pageLimit !== undefined && rows.length === pageLimit
  const unread = rows.filter((row) => row.unread)
  const ref = useRef<HTMLDialogElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const titleId = useId()
  const closeRef = useRef(onClose)
  const modalRef = useRef(false)
  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])
  const isPopover = presentation === 'popover'
  // Close or Escape on the popover: a modal one is closed first, so the page it made inert can take the focus back,
  // then the bell gets the focus and the host unmounts the panel.
  const dismissPopover = useCallback(() => {
    const dialog = ref.current
    if (modalRef.current && dialog?.open) dialog.close()
    if (openerRef.current?.isConnected) openerRef.current.focus()
    closeRef.current()
  }, [])
  useEffect(() => {
    const dialog = ref.current
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    openerRef.current = opener
    if (!dialog) return
    if (isPopover) {
      const control = dialog.parentElement
      const media = typeof window.matchMedia === 'function' ? window.matchMedia(PHONE) : null
      // The focus can fall to the page while the panel stays open (back from the phone layout, or after a press on a
      // part of the panel that takes none): the bell takes it, so Escape still closes the panel.
      const catchFocus = () => {
        const focused = document.activeElement
        if (dialog.open && (!focused || focused === document.body) && opener?.isConnected)
          opener.focus()
      }
      // Below 768px the panel fills the screen under the bar, so it is a modal dialog there: the focus moves in, the
      // covered page leaves keyboard navigation, and Escape or Close gives the focus back to the bell. From 768px it
      // is a nonmodal panel under the bell that closes when the focus or a press goes elsewhere. Crossing the width
      // while it is open opens it again the other way.
      const place = () => {
        const phone = media?.matches ?? false
        if (dialog.open && modalRef.current === phone) return
        const reopening = dialog.open
        if (dialog.open) dialog.close()
        modalRef.current = phone
        // The nonmodal panel opens without taking the focus from the bell, as `show()` would.
        if (phone && typeof dialog.showModal === 'function') dialog.showModal()
        else {
          dialog.setAttribute('open', '')
          if (reopening) catchFocus()
        }
      }
      place()
      const onPointerDown = (event: PointerEvent) => {
        if (!modalRef.current && !control?.contains(event.target as Node)) closeRef.current()
      }
      const onEscape = (event: KeyboardEvent) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          !control?.contains(event.target as Node)
        )
          return
        event.preventDefault()
        dismissPopover()
      }
      // After the press's own handlers, which may focus something or close the panel.
      let frame = 0
      const catchFocusSoon = () => {
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => {
          if (!modalRef.current) catchFocus()
        })
      }
      // The new target keeps the focus: the panel only gets out of its way. With no new target, the press may have
      // left the focus on the page, also when it ends outside the panel and no click lands on it.
      const onFocusOut = (event: FocusEvent) => {
        const next = event.relatedTarget
        if (modalRef.current) return
        if (!(next instanceof Node)) catchFocusSoon()
        else if (!control?.contains(next)) closeRef.current()
      }
      media?.addEventListener?.('change', place)
      dialog.addEventListener('click', catchFocusSoon)
      document.addEventListener('pointerdown', onPointerDown)
      control?.addEventListener('keydown', onEscape)
      control?.addEventListener('focusout', onFocusOut)
      return () => {
        cancelAnimationFrame(frame)
        media?.removeEventListener?.('change', place)
        dialog.removeEventListener('click', catchFocusSoon)
        document.removeEventListener('pointerdown', onPointerDown)
        control?.removeEventListener('keydown', onEscape)
        control?.removeEventListener('focusout', onFocusOut)
        if (dialog.open) dialog.close()
      }
    }
    dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [isPopover, dismissPopover])
  // The modal presentation leaves with the mobile dialog's motion.
  const leave = useMobileDialogMotion(ref, !isPopover)
  const dismissModal = () => leave(onClose)
  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      data-presentation={presentation}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (isPopover || event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        dismissModal()
      }}
      onCancel={(event) => {
        event.preventDefault()
        if (isPopover) dismissPopover()
        else dismissModal()
      }}
      onClick={(event) => {
        // A press outside the box lands on the backdrop: the modal's, or the phone panel's see-through one over the
        // bar, where it stands for the bell the panel made inert.
        if (event.target !== event.currentTarget || (isPopover && !modalRef.current)) return
        const box = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom
        ) {
          if (isPopover) dismissPopover()
          else dismissModal()
        }
      }}
    >
      <NotificationsPanel
        product="web"
        title="Notifications"
        titleId={titleId}
        actions={
          <>
            {onMarkRead && unread.length > 0 && (
              <Button
                variant="inline"
                className={styles.action}
                disabled={markingRead}
                onClick={() => onMarkRead(unread.map((row) => row.id))}
              >
                {atLimit ? `Mark ${unread.length} read` : 'Mark all read'}
              </Button>
            )}
            <CloseButton
              variant="filled"
              size="sm"
              className={styles.close}
              aria-label="Close"
              onClick={() => {
                if (isPopover) dismissPopover()
                else dismissModal()
              }}
            />
          </>
        }
      >
        {readFailed && state !== 'error' && (
          <p role="alert" className={styles.status}>
            Couldn’t mark notifications as read. Try again.
          </p>
        )}
        {state === 'loading' ? (
          <p className={styles.status} role="status">
            Loading notifications…
          </p>
        ) : null}
        {state === 'error' ? (
          <div className={styles.status}>
            <span role="alert">
              {readFailed && 'Couldn’t mark notifications as read. '}
              {rows.length > 0
                ? 'Couldn’t refresh notifications. Showing previous notifications.'
                : 'Couldn’t load notifications.'}
            </span>
            {onRetry && (
              <Button variant="inline" className={styles.action} onClick={onRetry}>
                Retry
              </Button>
            )}
          </div>
        ) : null}
        {state === 'ready' && rows.length === 0 ? (
          <div className={styles.empty}>
            <img src={emptyBell} width={120} height={120} alt="" />
            <h3 className={styles.emptyTitle}>No Notifications Yet</h3>
            <p className={styles.emptyMessage}>
              Say hi 👋, join the{' '}
              <Link
                href="/social/communities/e99471aa-31c4-4952-abf6-99905445f43b"
                onClick={onClose}
              >
                Decentraland Foundation Community
              </Link>
              , or drop into an event—this space will come to life.
            </p>
          </div>
        ) : null}
        {state !== 'loading' && rows.length > 0 ? (
          <ul className={styles.list}>
            {rows.map((row) => {
              const openRow = () => {
                if (row.unread && !markingRead) onMarkRead?.([row.id])
                onClose()
              }
              const readAction =
                row.unread && onMarkRead ? (
                  <Button
                    variant="text"
                    size="md"
                    iconOnly
                    className={styles.read}
                    disabled={markingRead}
                    aria-label={`Mark as read: ${row.title}`}
                    title="Mark as read"
                    onClick={() => onMarkRead([row.id])}
                  >
                    <span className={styles.readIndicator} aria-hidden="true" />
                    <GeneralCheck className={styles.readCheck} size={16} aria-hidden="true" />
                  </Button>
                ) : null
              const eventBadge = eventEntryBadge(row.type)
              if (eventBadge) {
                const { href } = row
                return (
                  <li key={row.id} data-unread={row.unread || undefined}>
                    <EventEntry
                      variant="web"
                      badge={eventBadge}
                      title={row.title}
                      description={row.description}
                      time={row.time}
                      image={row.eventImage}
                      unread={row.unread && !readAction}
                      renderLink={
                        href
                          ? ({ className, children }) => (
                              <Link className={className} href={href} onClick={openRow}>
                                {children}
                              </Link>
                            )
                          : undefined
                      }
                    />
                    {readAction}
                  </li>
                )
              }
              const Icon = notificationIcon(row.type)
              const body = (
                <>
                  <span className={styles.media} aria-hidden="true">
                    {row.standalone || !row.image ? (
                      <Icon className={styles.typeIcon} size={48} />
                    ) : (
                      <>
                        <img
                          className={styles.thumbnail}
                          src={row.image}
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          alt=""
                          onError={(event) => {
                            if (event.currentTarget.getAttribute('src') !== defaultThumbnail)
                              event.currentTarget.src = defaultThumbnail
                          }}
                        />
                        <Icon className={styles.badge} size={22} />
                      </>
                    )}
                  </span>
                  <span className={styles.copy}>
                    <strong className={styles.title}>{row.title}</strong>
                    {row.description ? (
                      <span className={styles.description}>{row.description}</span>
                    ) : null}
                    <small className={styles.time}>{row.time}</small>
                  </span>
                </>
              )
              return (
                <li key={row.id} data-unread={row.unread || undefined}>
                  {row.href ? (
                    <Link className={styles.row} href={row.href} onClick={openRow}>
                      {body}
                    </Link>
                  ) : (
                    <div className={styles.row}>{body}</div>
                  )}
                  {readAction}
                </li>
              )
            })}
          </ul>
        ) : null}
        {atLimit && <p className={styles.limit}>Showing your latest {pageLimit} notifications</p>}
      </NotificationsPanel>
    </dialog>
  )
}
