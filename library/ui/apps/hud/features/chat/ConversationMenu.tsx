
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'
import { communityIdOf } from '@explorer-core/engine/communityChannel'
import { track } from '@explorer-core/lib/analytics'
import { autoTranslates, setAutoTranslate } from '@explorer-core/features/chat/translation'
import { GeneralLeftArrow, MenusDelete, MenusNotifications, MenusTranslate } from '@dcl/one-ui'
import { ContextMenu, type ContextMenuItem } from '../../design'
import { pressedWith, releasePointerFocus } from '../../lib/pressedWith'
import { KebabDots } from './ChatIcons'
import { PING_MODES, clearPingMode, setPingMode, usePingPrefs } from './ping'
import { useTranslationPrefs } from './useTranslation'
import { getHudScale, subscribeHudScale } from '@explorer-core/lib/hudScale'
import styles from './Chat.module.css'

export const PING_LABEL = 'Notification Ping'

export interface ConversationMenuEntry {
  label: string
  danger?: boolean
  onClick: () => void
}

export const AUTO_TRANSLATE_LABEL = 'Auto-Translate'

export const CHAT_MENU_WIDTH = 260

export const MENU_LAYER = 'data-chat-menu'

export const ChatMenuOpen = createContext<(open: boolean) => void>(() => {})

export function useAnchoredMenu(anchor: (button: DOMRect, scale: number) => { left: number; top: number }, onDismiss?: () => void): {
  open: boolean
  at: { left: number; top: number } | null
  button: React.RefObject<HTMLButtonElement | null>
  menu: React.RefObject<HTMLDivElement | null>
  toggle: (event: React.MouseEvent<HTMLElement>) => void
  close: () => void
  byKeyboard: React.RefObject<boolean>
} {
  const [open, setOpen] = useState(false)
  const [at, setAt] = useState<{ left: number; top: number } | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const byKeyboard = useRef(false)
  const reportOpen = useContext(ChatMenuOpen)
  const anchorRef = useRef(anchor)
  anchorRef.current = anchor
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss
  const dismiss = useCallback(() => {
    setOpen(false)
    dismissRef.current?.()
  }, [])
  const close = useCallback(() => {
    if (byKeyboard.current && menu.current?.contains(document.activeElement)) button.current?.focus()
    dismiss()
  }, [dismiss])
  const place = useCallback(() => {
    const r = button.current?.getBoundingClientRect()
    setAt(r != null ? anchorRef.current(r, getHudScale()) : { left: 0, top: 0 })
  }, [])
  const toggle = (event: React.MouseEvent<HTMLElement>): void => {
    releasePointerFocus(event)
    if (open) return close()
    byKeyboard.current = pressedWith(event) === 'keyboard'
    place()
    setOpen(true)
  }
  useEffect(() => {
    if (!open) return
    window.addEventListener('resize', place)
    const off = subscribeHudScale(place)
    return () => {
      window.removeEventListener('resize', place)
      off()
    }
  }, [open, place])
  useEffect(() => {
    if (!open) return
    reportOpen(true)
    return () => reportOpen(false)
  }, [open, reportOpen])
  useEffect(() => {
    if (!open || !byKeyboard.current) return
    menu.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus()
  }, [open])
  // Tab leaves the menu from its button, so the browser's Tab moves on from there
  useEffect(() => {
    const layer = menu.current
    if (!open || layer == null) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return
      button.current?.focus()
      dismiss()
    }
    layer.addEventListener('keydown', onKey)
    return () => layer.removeEventListener('keydown', onKey)
  }, [open, at, dismiss])
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node
      if (button.current?.contains(t) || menu.current?.contains(t)) return
      dismiss()
    }
    document.addEventListener('pointerdown', onDown, true)
    const off = registerCancelLayer(close)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      off()
    }
  }, [open, close, dismiss])
  return { open, at, button, menu, toggle, close, byKeyboard }
}

const besideKebab = (r: DOMRect, scale: number): { left: number; top: number } => ({ left: r.left - 45 * scale, top: r.top - 14 * scale })

export function ConversationMenu({ channel, entries = [] }: { channel: string; entries?: ConversationMenuEntry[] }): React.JSX.Element {
  const [page, setPage] = useState<'root' | 'ping'>('root')
  const prefs = usePingPrefs()
  const translating = autoTranslates(useTranslationPrefs(), channel)
  const { open, at, button, menu, toggle, close, byKeyboard } = useAnchoredMenu(besideKebab, () => setPage('root'))
  useEffect(() => {
    if (!open || !byKeyboard.current) return
    menu.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus()
  }, [open, page, menu, byKeyboard])
  const override = prefs.channels[channel]
  const items: ContextMenuItem[] =
    page === 'root'
      ? [
          { kind: 'submenu', label: PING_LABEL, icon: <MenusNotifications size={20} />, onClick: () => setPage('ping') },
          {
            kind: 'toggle', label: AUTO_TRANSLATE_LABEL, icon: <MenusTranslate size={20} />, checked: translating,
            onChange: (on) => {
              setAutoTranslate(channel, on)
              const scope = channel === 'Nearby' ? 'NEARBY' : communityIdOf(channel) != null ? 'COMMUNITY' : 'USER'
              track('switch_autotranslate', { enabled: on, scope })
            }
          },
          ...(entries.length > 0 ? [{ kind: 'separator' } as ContextMenuItem] : []),
          ...entries.map((e): ContextMenuItem => ({ label: e.label, danger: e.danger, icon: e.danger ? <MenusDelete size={20} /> : undefined, onClick: () => { close(); e.onClick() } }))
        ]
      : [
          { kind: 'title', label: PING_LABEL },
          { kind: 'option', label: 'Default', checked: override == null, onClick: () => { clearPingMode(channel); close() } },
          ...PING_MODES.map((m): ContextMenuItem => ({ kind: 'option', label: m.label, checked: override === m.mode, onClick: () => { setPingMode(channel, m.mode); close() } })),
          { kind: 'separator' },
          { label: 'Back', icon: <GeneralLeftArrow size={20} />, onClick: () => setPage('root') }
        ]
  return (
    <>
      <button ref={button} type="button" className={styles.kebab} aria-label="Conversation options" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
        <KebabDots />
      </button>
      {open && at != null && createPortal(
        <div ref={menu} className={styles.menuLayer} style={at} {...{ [MENU_LAYER]: '' }}>
          <ContextMenu items={items} width={CHAT_MENU_WIDTH} onBack={page === 'ping' ? () => setPage('root') : undefined} />
        </div>,
        document.body
      )}
    </>
  )
}
