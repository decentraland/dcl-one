import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { GeneralCheck } from '../../foundations/icons/general'
import { pressedWith } from '../ContextMenu/pressedWith'
import styles from './OptionMenu.module.css'

/** A single choice: one option is the section's value, marked with a check. */
export interface OptionSection<T extends string = string> {
  kind?: 'choice'
  label: string
  options: readonly { id: T; label: string }[]
  value: T
  onChange: (id: T) => void
}

/** Options turned on and off on their own, each with a box (Figma's dropdown-entry with a filled checkbox). */
export interface OptionToggleSection {
  kind: 'toggle'
  label: string
  options: readonly {
    id: string
    label: string
    checked: boolean
    onChange: (checked: boolean) => void
    /** Shown but not pressable; `note` says why. */
    disabled?: boolean
    /** A line under the option that describes it, read with it. */
    note?: string
  }[]
}

export interface OptionMenuProps {
  sections: readonly (OptionSection | OptionToggleSection)[]
  /** A press outside the list and the element that holds it (the button that toggles it sits there). */
  onClose: () => void
  /** The mark of a chosen option, 14px; it takes the check's colour. A plain check without it. */
  check?: ReactNode
  /**
   * Called as the list mounts, with a function that closes it; what it returns runs as the list leaves. A host
   * registers the list there with whatever closes its layers.
   */
  whileOpen?: (close: () => void) => () => void
  /**
   * Moves the focus into the list as it opens (the chosen option, else the first), for a list opened from the
   * keyboard; it goes back to where it was as the list leaves with it inside. A pointer open leaves the focus alone.
   */
  focusOnOpen?: boolean
  className?: string
}

/**
 * A light list of sections: single-choice ones (sort by), each chosen option marked with a check, and toggle ones
 * (view), each option a box of its own. The arrows, Home and End move the focus between its options and go no further
 * (the game under a HUD hears none of them), and Tab closes it. A pointer press on an option keeps no focus. It
 * handles no Escape: the host's `whileOpen` layer closes it, so one key never closes it and what lies under it.
 */
export function OptionMenu({ sections, onClose, check, whileOpen, focusOnOpen = false, className }: OptionMenuProps) {
  const root = useRef<HTMLDivElement>(null)
  const noteId = useId()
  const opened = useRef(whileOpen)
  useEffect(() => {
    opened.current = whileOpen
  })
  useEffect(() => {
    const press = (event: MouseEvent): void => {
      const target = event.target as Node
      const node = root.current
      if (node != null && !node.contains(target) && !(node.parentElement?.contains(target) ?? false)) onClose()
    }
    document.addEventListener('mousedown', press)
    const off = opened.current?.(onClose)
    return () => {
      document.removeEventListener('mousedown', press)
      off?.()
    }
  }, [onClose])
  const takeFocus = useRef(focusOnOpen)
  useEffect(() => {
    const node = root.current
    const before = document.activeElement
    if (node == null || !takeFocus.current) return
    const items = menuItems(node)
    ;(items.find((item) => item.getAttribute('aria-checked') === 'true' && item.getAttribute('role') === 'menuitemradio') ?? items[0])?.focus()
    return () => {
      // The list leaves with the focus in it (or the focus already fell to the page): back to where it was.
      const now = document.activeElement
      const lost = now == null || now === document.body || node.contains(now)
      if (lost && before instanceof HTMLElement && before.isConnected) before.focus()
    }
  }, [])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Tab') {
      onClose()
      return
    }
    if (!MENU_KEYS.has(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const node = root.current
    if (node == null) return
    const items = menuItems(node)
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLElement)
    const to =
      event.key === 'ArrowDown' ? (at + 1) % items.length
      : event.key === 'ArrowUp' ? (at <= 0 ? items.length : at) - 1
      : event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : null
    if (to != null) items[to]?.focus()
  }
  return (
    <div ref={root} className={[styles.menu, className].filter(Boolean).join(' ')} role="menu"
      onKeyDown={keyDown}
      onKeyUp={(event) => {
        if (MENU_KEYS.has(event.key)) event.stopPropagation()
      }}
      onClick={(event) => {
        // a pointer press keeps no focus: the next key is the game's
        if (event.target instanceof Element && event.target.closest('[role^="menuitem"]') != null && pressedWith(event) === 'pointer') {
          ;(document.activeElement as HTMLElement | null)?.blur()
        }
      }}
    >
      {sections.map((section, index) => (
        <div key={section.label} className={styles.section}>
          {index > 0 && <span className={styles.separator} aria-hidden="true" />}
          <span className={styles.label}>{section.label}</span>
          {section.kind === 'toggle'
            ? section.options.map((option) => (
                <div key={option.id} className={styles.toggleRow}>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={option.checked}
                    aria-disabled={option.disabled || undefined}
                    aria-describedby={option.note != null ? `${noteId}-${option.id}` : undefined}
                    className={`${styles.option} ${styles.toggle}`}
                    onClick={() => {
                      if (!option.disabled) option.onChange(!option.checked)
                    }}
                  >
                    <span className={styles.box} data-checked={option.checked || undefined} aria-hidden="true">
                      {option.checked && <GeneralCheck size={16} />}
                    </span>
                    {option.label}
                  </button>
                  {option.note != null && (
                    <span id={`${noteId}-${option.id}`} className={styles.note}>
                      {option.note}
                    </span>
                  )}
                </div>
              ))
            : section.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={option.id === section.value}
                  className={styles.option}
                  onClick={() => section.onChange(option.id)}
                >
                  {option.label}
                  {option.id === section.value && (
                    <span className={styles.check} aria-hidden="true">
                      {check ?? <CheckMark />}
                    </span>
                  )}
                </button>
              ))}
        </div>
      ))}
    </div>
  )
}

const MENU_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End'])

/** The options the arrows move between; a disabled one keeps the focus, so its note is read. */
function menuItems(node: HTMLElement): HTMLElement[] {
  return [...node.querySelectorAll<HTMLElement>('[role^="menuitem"]')]
}

function CheckMark() {
  return (
    <svg
      viewBox="0 0 14 14"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.5 7.5l3 3 6-7" />
    </svg>
  )
}
