import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModalEscape } from '../Tooltip/ModalPortalContext'
import { Button } from '../Button/Button'
import { ContextMenu, FIRST_ROW, type ContextMenuItem, type MenuWhileOpen } from './ContextMenu'
import { pressedWith } from './pressedWith'
import styles from './ContextMenu.module.css'

export interface KebabMenuProps {
  /** The button's accessible name. */
  label: string
  /** `close` shuts the menu; an entry calls it before its action. */
  items: (close: () => void) => ContextMenuItem[]
  size?: 'sm' | 'md'
  /** However the menu closed. */
  onClosed?: () => void
  whileOpen?: MenuWhileOpen
}

/** A kebab button that opens a ContextMenu below it, right-aligned. It closes on a press outside. */
export function KebabMenu({ label, items, size = 'md', onClosed, whileOpen }: KebabMenuProps) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const focusOnOpen = useRef(false)
  const returnFocus = useRef(false)
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null)
  const closed = useRef(onClosed)
  const opened = useRef(whileOpen)
  useEffect(() => {
    closed.current = onClosed
    opened.current = whileOpen
  })
  const close = useCallback(() => {
    if (returnFocus.current && surface.current?.contains(document.activeElement)) {
      trigger.current?.focus({ preventScroll: true })
    }
    focusOnOpen.current = false
    returnFocus.current = false
    setPosition(null)
    setOpen(false)
    closed.current?.()
  }, [])
  const modal = useModalEscape(open && whileOpen == null, () => {
    if (surface.current?.contains(document.activeElement)) {
      trigger.current?.focus({ preventScroll: true })
    }
    close()
  })
  // Inside a dialog the menu joins the dialog's top layer, so the dialog's overflow does not clip it.
  const portal = modal?.portal
  const focusFirstRow = () => {
    const row = surface.current?.querySelector<HTMLElement>(FIRST_ROW)
    if (!row) return false
    returnFocus.current = true
    row.focus({ preventScroll: true })
    return true
  }

  useLayoutEffect(() => {
    if (!open || !portal) return
    const measure = () => {
      const rect = trigger.current?.getBoundingClientRect()
      if (!rect) return
      // A fixed box's `right` is measured from the viewport without its scrollbar.
      setPosition({ top: rect.bottom, right: document.documentElement.clientWidth - rect.right })
    }
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [open, portal])

  useLayoutEffect(() => {
    if (!open || !portal || !position || !focusOnOpen.current) return
    focusOnOpen.current = false
    focusFirstRow()
  }, [open, portal, position])

  useEffect(() => {
    if (!open) return
    const press = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!root.current?.contains(target) && !surface.current?.contains(target)) close()
    }
    document.addEventListener('pointerdown', press, true)
    const off = opened.current?.(close)
    return () => {
      document.removeEventListener('pointerdown', press, true)
      off?.()
    }
  }, [open, close])
  const dots = size === 'sm' ? 16 : 18
  const menu = open && (
    <div
      ref={surface}
      className={portal ? styles.kebabPortal : styles.kebabMenu}
      style={portal ? (position ?? { visibility: 'hidden' }) : undefined}
      onKeyDown={(event) => {
        if (!portal || event.key !== 'Tab' || event.defaultPrevented) return
        // Resume Tab order from the trigger, since the portal follows the dialog's other controls:
        // Tab moves on from it, and Shift+Tab stops on it, as it does from an inline menu.
        if (event.shiftKey) event.preventDefault()
        trigger.current?.focus({ preventScroll: true })
        close()
      }}
    >
      <ContextMenu items={items(close)} whileSubmenuOpen={whileOpen} />
    </div>
  )
  return (
    <div ref={root} className={styles.kebabWrap}>
      <Button
        ref={trigger}
        appearance="hud"
        control="square"
        variant="faint"
        size={size}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        active={open}
        onClick={(event) => {
          if (open) close()
          else {
            focusOnOpen.current = pressedWith(event) === 'keyboard'
            setOpen(true)
          }
        }}
        onKeyDown={(event) => {
          if (portal && open && event.key === 'Tab' && !event.shiftKey && focusFirstRow()) {
            event.preventDefault()
          }
        }}
      >
        <svg viewBox="0 0 24 24" width={dots} height={dots} fill="currentColor" aria-hidden="true">
          <circle cx="12" cy="5" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="12" cy="19" r="2" />
        </svg>
      </Button>
      {portal ? createPortal(menu, portal) : menu}
    </div>
  )
}
