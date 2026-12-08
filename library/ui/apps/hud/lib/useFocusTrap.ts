// Trap keyboard focus inside an element while it's the active overlay. Used by PopupHost (the topmost
// popup) and the self-contained CrashModal — anywhere that owns a modal surface and must keep
// Tab/Shift+Tab inside it. Focuses the element on activate, cycles at the ends, restores focus on close.
import { useEffect, type RefObject } from 'react'
import { isInputLocked } from '@explorer-core/lib/inputLock'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'

function tabbable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && el.closest('[inert]') == null)
}

export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const root = ref.current
    if (!active || !root) return
    const prev = document.activeElement
    root.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return
      const at = document.activeElement
      if (at !== root && !(at instanceof Node && root.contains(at))) return
      const f = tabbable(root)
      if (!f.length) {
        e.preventDefault()
        root.focus()
        return
      }
      const first = f[0]
      const last = f[f.length - 1]
      if (e.shiftKey && (at === first || at === root)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (at === last || at === root)) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      // Don't hand focus back while a fatal overlay owns input: the popup trap deactivates exactly
      // because the crash modal took the lock, and it has already focused itself — restoring here
      // would yank focus out of it and back onto the opener behind the scrim.
      if (prev instanceof HTMLElement && !isInputLocked()) prev.focus()
    }
  }, [ref, active])
}
