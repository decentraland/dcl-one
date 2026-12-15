import { useEffect, useRef, type ReactNode } from 'react'
import { GeneralCheck } from '../../foundations/icons/general'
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
  options: readonly { id: string; label: string; checked: boolean; onChange: (checked: boolean) => void }[]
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
  className?: string
}

/**
 * A light list of sections: single-choice ones (sort by), each chosen option marked with a check, and toggle ones
 * (view), each option a box of its own.
 */
export function OptionMenu({ sections, onClose, check, whileOpen, className }: OptionMenuProps) {
  const root = useRef<HTMLDivElement>(null)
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
  return (
    <div ref={root} className={[styles.menu, className].filter(Boolean).join(' ')} role="menu">
      {sections.map((section, index) => (
        <div key={section.label} className={styles.section}>
          {index > 0 && <span className={styles.separator} aria-hidden="true" />}
          <span className={styles.label}>{section.label}</span>
          {section.kind === 'toggle'
            ? section.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={option.checked}
                  className={`${styles.option} ${styles.toggle}`}
                  onClick={() => option.onChange(!option.checked)}
                >
                  <span className={styles.box} data-checked={option.checked || undefined} aria-hidden="true">
                    {option.checked && <GeneralCheck size={16} />}
                  </span>
                  {option.label}
                </button>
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
