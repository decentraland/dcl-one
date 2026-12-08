import { useEffect, useLayoutEffect, useState, type MouseEvent } from 'react'
import type { AnchoredMenuProps } from '../../../components/ContextMenu/AnchoredMenu'

/** The room between a Share button and its menu. */
const GAP = 4
// AnchoredMenu opens 11px right of and 18px above its point.
const OFFSET_X = 11
const OFFSET_Y = 18

type Open = { opener: HTMLElement; x: number; y: number; placed: boolean }

/**
 * A card's Share button and the AnchoredMenu it opens (Share on X, Copy link, as the Explorer HUD's cards do). The menu
 * is drawn over the page, so a card that clips its overflow does not cut it: under the button at its left, or above it
 * where the window has no room below. A scroll that moves the button (the page's, a rail's) closes it, since the menu
 * would no longer sit by it. `label` names the button and the menu.
 */
export function useShareMenu(label: string): {
  trigger: {
    'aria-label': string
    'aria-haspopup': 'menu'
    'aria-expanded': boolean
    onClick: (event: MouseEvent<HTMLElement>) => void
  }
  menu: Pick<AnchoredMenuProps, 'open' | 'anchor' | 'ignore' | 'onClose' | 'aria-label'>
} {
  const [open, setOpen] = useState<Open | null>(null)

  useLayoutEffect(() => {
    if (!open || open.placed) return
    const menu = document.querySelector(`[role="menu"][aria-label=${JSON.stringify(label)}]`)
    const button = open.opener.getBoundingClientRect()
    const height = menu?.getBoundingClientRect().height ?? 0
    const above =
      button.bottom + GAP + height > window.innerHeight && button.top - GAP - height >= 0
    setOpen({ ...open, placed: true, y: above ? button.top - GAP - height + OFFSET_Y : open.y })
  }, [open, label])

  useEffect(() => {
    if (!open) return
    const opener = open.opener
    const { left, top } = opener.getBoundingClientRect()
    const scrolled = () => {
      const now = opener.getBoundingClientRect()
      if (Math.abs(now.left - left) > 1 || Math.abs(now.top - top) > 1) setOpen(null)
    }
    document.addEventListener('scroll', scrolled, { capture: true, passive: true })
    return () => document.removeEventListener('scroll', scrolled, { capture: true })
  }, [open?.opener])

  return {
    trigger: {
      'aria-label': label,
      'aria-haspopup': 'menu',
      'aria-expanded': open != null,
      onClick: (event) => {
        if (open) return setOpen(null)
        const opener = event.currentTarget
        const rect = opener.getBoundingClientRect()
        setOpen({ opener, placed: false, x: rect.left - OFFSET_X, y: rect.bottom + GAP + OFFSET_Y })
      }
    },
    menu: {
      open: open != null,
      anchor: open ?? { x: 0, y: 0 },
      ignore: open?.opener,
      onClose: () => setOpen(null),
      'aria-label': label
    }
  }
}
