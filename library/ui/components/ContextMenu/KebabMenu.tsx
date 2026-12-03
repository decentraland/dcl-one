import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentPropsWithRef, ReactElement, RefObject } from 'react'

import { createPortal } from 'react-dom'
import { useModalEscape } from '../Modal/ModalPortalContext'
import { Button } from '../Button/Button'
import { ContextMenu, FIRST_ROW, type ContextMenuItem, type MenuWhileOpen } from './ContextMenu'
import { pressedWith } from './pressedWith'
import styles from './ContextMenu.module.css'

type MenuTriggerProps = Pick<ComponentPropsWithRef<'button'>, 'type' | 'aria-label' | 'aria-haspopup' | 'aria-expanded' | 'onClick' | 'onKeyDown'> & {
  ref: RefObject<HTMLButtonElement | null>
}
export interface KebabMenuProps {
  /** The button's accessible name. */
  label: string
  /** `close` shuts the menu; an entry calls it before its action. */
  items: (close: () => void) => ContextMenuItem[]
  size?: 'sm' | 'md'
  /** However the menu closed. */
  onClosed?: () => void
  whileOpen?: MenuWhileOpen
  /** Full-size web menus use a host portal to escape scrolling containers. */
  portalTarget?: () => HTMLElement
  /** Renders the host's trigger with the shared button semantics and handlers. */
  renderTrigger?: (props: MenuTriggerProps) => ReactElement
  appearance?: 'creators'
  tone?: 'dark'
  menuTestId?: string
}

/** A kebab button that opens a ContextMenu below it, right-aligned. It closes on a press outside. */
export function KebabMenu({
  label,
  items,
  size = 'md',
  onClosed,
  whileOpen,
  portalTarget,
  renderTrigger,
  appearance,
  tone,
  menuTestId
}: KebabMenuProps) {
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
  const portal = modal?.portal ?? (open ? portalTarget?.() : undefined)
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
      if (appearance === 'creators') {
        const height = surface.current?.offsetHeight ?? 0
        const top = rect.bottom + 8 + height <= window.innerHeight ? rect.bottom + 8 : Math.max(8, rect.top - 8 - height)
        setPosition({ top, right: Math.max(8, window.innerWidth - rect.right) })
      } else {
        setPosition({ top: rect.bottom, right: document.documentElement.clientWidth - rect.right })
      }
    }
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [open, portal, appearance])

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
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      close()
    }
    const escapeOutsideModal = appearance === 'creators' && !modal
    document.addEventListener('pointerdown', press, true)
    if (escapeOutsideModal) document.addEventListener('keydown', escape)
    const off = opened.current?.(close)
    return () => {
      document.removeEventListener('pointerdown', press, true)
      if (escapeOutsideModal) document.removeEventListener('keydown', escape)
      off?.()
    }
  }, [open, close, appearance, modal])
  const dots = size === 'sm' ? 16 : 18
  const triggerProps: MenuTriggerProps = {
    ref: trigger,
    type: 'button',
    'aria-label': label,
    'aria-haspopup': 'menu',
    'aria-expanded': open,
    onClick: (event) => {
      if (open) close()
      else {
        focusOnOpen.current = pressedWith(event) === 'keyboard'
        setOpen(true)
      }
    },
    onKeyDown: (event) => {
      if (portal && open && event.key === 'Tab' && !event.shiftKey && focusFirstRow()) {
        event.preventDefault()
      }
    }
  }
  const menu = open && (
    <div
      ref={surface}
      className={appearance === 'creators' ? styles.creatorsPortal : portal ? styles.kebabPortal : styles.kebabMenu}
      style={portal ? position ?? { visibility: 'hidden' } : undefined}
      onKeyDown={(event) => {
        if (!portal || event.key !== 'Tab' || event.defaultPrevented) return
        // Resume Tab order from the trigger, since the portal follows the dialog's other controls.
        trigger.current?.focus({ preventScroll: true })
        close()
      }}
    >
      <ContextMenu items={items(close)} whileSubmenuOpen={whileOpen} appearance={appearance} tone={tone} testId={menuTestId} />
    </div>
  )
  return (
    <div ref={root} className={appearance === 'creators' ? styles.creatorsWrap : styles.kebabWrap}>
      {renderTrigger ? renderTrigger(triggerProps) : (
        <Button {...triggerProps} appearance="hud" control="square" variant="faint" size={size} active={open}>
          <svg viewBox="0 0 24 24" width={dots} height={dots} fill="currentColor" aria-hidden="true">
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
          </svg>
        </Button>
      )}
      {portal ? createPortal(menu, portal) : menu}
    </div>
  )
}
