// Trap keyboard focus inside an element while it's the active overlay. Used by PopupHost (the topmost
// popup) and the self-contained CrashModal — anywhere that owns a modal surface and must keep
// Tab/Shift+Tab inside it. Focuses the element on activate, cycles at the ends, restores focus on close.
import { useEffect, type RefObject } from 'react'
import { isInputLocked } from '@explorer-core/lib/inputLock'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'

/** The controls Tab stops at, in order: focusable, not taken out of the sequence (`tabIndex=-1`, a roving
 *  tab list's unselected tabs) and not inside an inert subtree. */
function tabbable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && el.closest('[inert]') == null)
}

/** The active traps, the last activated on top. */
const traps: HTMLElement[] = []
/** What each trap gives the focus back to when it closes: what had it when the trap first took it. A trap
 *  that steps down under a newer one (a popup opened from inside it) keeps its entry, so the newer trap
 *  records the control that opened it, and the lower one still returns to its own opener at the end. */
const openers = new WeakMap<HTMLElement, Element | null>()

/** While `active`, trap focus inside `ref`: focus it on activate, cycle Tab/Shift+Tab within it, and
 *  restore focus to the previously-focused element when it closes. No-op while `ref` is unmounted.
 *  Only focus on the element or inside it is cycled: an upper dialog (a popup over it) keeps its own.
 *  A focus that fell to the page (a pointer press that released it, a control that went away) belongs to
 *  no trap, so the top one watches that Tab: the browser moves on from where the focus was, which is
 *  usually inside the trap, and a move that lands outside it goes to its first control (Shift+Tab, its
 *  last). */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const root = ref.current
    if (!active || !root) return
    const prev = openers.has(root) ? openers.get(root) : document.activeElement
    openers.set(root, prev ?? null)
    traps.push(root)
    // back on top after a newer trap closed, the focus that one gave back (inside this one) stays
    if (!(document.activeElement instanceof Node && root.contains(document.activeElement))) root.focus()
    // The deferred correction of a Tab from the page, cleared when the trap lets go so it cannot pull the focus
    // back into a trap that is no longer active.
    let pending: ReturnType<typeof setTimeout> | undefined
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return
      const at = document.activeElement
      if (at == null || at === document.body) {
        if (traps.at(-1) !== root) return
        const back = e.shiftKey
        clearTimeout(pending)
        pending = setTimeout(() => {
          pending = undefined
          const now = document.activeElement
          if (now instanceof Node && root.contains(now)) return
          const f = tabbable(root)
          ;((back ? f.at(-1) : f[0]) ?? root).focus()
        })
        return
      }
      if (at !== root && !(at instanceof Node && root.contains(at))) return
      const f = tabbable(root)
      if (!f.length) {
        e.preventDefault()
        root.focus()
        return
      }
      const first = f[0]
      const last = f[f.length - 1]
      // From the element itself (where it starts) Shift+Tab goes to the last control, Tab to the first.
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
      clearTimeout(pending)
      traps.splice(traps.lastIndexOf(root), 1)
      // Still in the page, the trap only stepped down (under a newer trap, or under the fatal overlay's lock):
      // the focus stays where it is, for the newer trap to record and give back, and the opener is kept.
      if (root.isConnected) return
      openers.delete(root)
      // Don't hand focus back while a fatal overlay owns input: the popup trap deactivates exactly
      // because the crash modal took the lock, and it has already focused itself — restoring here
      // would yank focus out of it and back onto the opener behind the scrim.
      if (prev instanceof HTMLElement && !isInputLocked()) prev.focus()
    }
  }, [ref, active])
}
