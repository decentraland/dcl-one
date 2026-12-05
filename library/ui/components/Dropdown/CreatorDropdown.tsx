import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useModalEscape } from '../Modal/ModalPortalContext'
import { useDropdownInteraction } from './useDropdownInteraction'
import styles from './CreatorDropdown.module.css'

export type CreatorDropdownOption<T extends string> = {
  value: T
  label: string
  disabled?: boolean
  icon?: ReactNode
  trailing?: ReactNode
  /** A shorter label for the trigger, without the trailing badge. */
  triggerLabel?: string
  dividerBefore?: boolean
}

type Common<T extends string> = {
  appearance: 'creators'
  options: readonly CreatorDropdownOption<T>[]
  portalTarget?: () => HTMLElement
  placeholder?: string
  variant?: 'default' | 'glyph' | 'compact'
  tone?: 'default' | 'dark'
  inlineLabel?: string
  disabled?: boolean
  ariaLabel?: string
  testId: string
}

export type CreatorDropdownProps<T extends string> = Common<T> & (
  | { multiple?: false; value: T | null; onChange: (value: T) => void; valueText?: never }
  | { multiple: true; value: readonly T[]; onChange: (value: T[]) => void; valueText?: string }
)

const VIEWPORT_MARGIN = 8
const TRIGGER_GAP = 6
const LIST_MIN_WIDTH = { default: 230, glyph: 150, compact: 230 }

export function CreatorDropdown<T extends string>(props: CreatorDropdownProps<T>) {
  const {
    options,
    portalTarget,
    placeholder,
    variant = 'default',
    tone = 'default',
    inlineLabel,
    disabled = false,
    multiple,
    valueText,
    ariaLabel,
    testId
  } = props
  const id = useId()
  const listId = `${id}-list`
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const [position, setPosition] = useState<CSSProperties>()
  const { active, setActive, chosen, chosenOptions, open, enabled, show, close, choose, keyDown, optionId } =
    useDropdownInteraction(options, props, { id, disabled, preserveSelectionOrder: true })
  const closeAndFocus = () => {
    close()
    trigger.current?.focus({ preventScroll: true })
  }
  const modal = useModalEscape(open, closeAndFocus)
  const target = open && typeof document !== 'undefined'
    ? modal?.portal ?? portalTarget?.() ?? document.body
    : null
  const selected = chosenOptions[0]
  const summary = multiple && selected ? (valueText ?? chosenOptions.map((option) => option.label).join(', ')) : placeholder

  useEffect(() => {
    if (!open) return
    function press(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target) && !list.current?.contains(event.target)) close()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      closeAndFocus()
    }
    document.addEventListener('pointerdown', press)
    if (!modal) document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', press)
      if (!modal) document.removeEventListener('keydown', escape)
    }
  }, [open, modal])

  useLayoutEffect(() => {
    if (!target) return
    function place() {
      const at = root.current?.getBoundingClientRect()
      const popup = list.current
      if (!at || !popup) return
      const space = window.innerWidth - 2 * VIEWPORT_MARGIN
      const width = Math.min(Math.max(at.width, LIST_MIN_WIDTH[variant]), space)
      const left = Math.max(VIEWPORT_MARGIN, Math.min(at.left, window.innerWidth - width - VIEWPORT_MARGIN))
      const below = at.bottom + TRIGGER_GAP
      const top = below + popup.offsetHeight <= window.innerHeight
        ? below
        : Math.max(VIEWPORT_MARGIN, at.top - TRIGGER_GAP - popup.offsetHeight)
      setPosition({ left, top, width })
    }
    place()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    if (root.current) observer?.observe(root.current)
    if (list.current) observer?.observe(list.current)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [target, variant])

  return (
    <div className={styles.wrap} ref={root}>
      <button
        className={styles.trigger}
        ref={trigger}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-label={multiple && ariaLabel && summary ? `${ariaLabel}: ${summary}` : ariaLabel ?? inlineLabel}
        disabled={disabled}
        data-testid={testId}
        data-value={props.multiple ? undefined : props.value ?? undefined}
        data-count={multiple ? chosen.length : undefined}
        data-variant={variant}
        data-tone={tone}
        onClick={(event) => {
          event.currentTarget.focus()
          if (open) close()
          else show()
        }}
        onBlur={close}
        onKeyDown={keyDown}
      >
        {inlineLabel && <span className={styles.inlineLabel}>{inlineLabel}</span>}
        {variant === 'glyph' && !multiple ? (
          <span className={styles.optionLabel} title={selected?.label}>{selected?.icon}</span>
        ) : (
          <span
            className={styles.triggerLabel}
            data-placeholder={selected ? undefined : true}
            data-align={inlineLabel ? 'end' : undefined}
          >
            {multiple ? <span className={styles.summary}>{summary}</span> : (
              <>
                <span className={styles.optionLabel}>
                  {selected?.icon}
                  <span>{selected ? selected.triggerLabel ?? selected.label : placeholder}</span>
                </span>
                {selected?.trailing && !selected.triggerLabel && (
                  <span className={styles.trailing}>{selected.trailing}</span>
                )}
              </>
            )}
          </span>
        )}
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
          <path d={variant === 'compact' ? 'M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z' : 'm7 10 5 5 5-5z'} />
        </svg>
      </button>
      {target && createPortal(
        <ul
          className={styles.listbox}
          ref={list}
          role="listbox"
          id={listId}
          aria-multiselectable={multiple || undefined}
          aria-label={ariaLabel ?? inlineLabel}
          data-testid={`${testId}-listbox`}
          data-tone={tone}
          style={position}
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
        >
          {options.map((option, index) => {
            const checked = chosen.includes(option.value)
            return (
              <li className={styles.optionGroup} key={option.value} data-divider={option.dividerBefore || undefined}>
                <div
                  className={styles.option}
                  id={optionId(index)}
                  role="option"
                  aria-selected={checked}
                  aria-disabled={option.disabled || undefined}
                  data-active={index === active || undefined}
                  data-testid={`${testId}-option-${option.value}`}
                  onPointerEnter={() => enabled(index) && setActive(index)}
                  onPointerLeave={() => {
                    if (!multiple) setActive(options.findIndex((current) => current.value === selected?.value))
                  }}
                  onClick={() => choose(index)}
                >
                  <span className={styles.optionLabel}>
                    {multiple && (
                      <span className={styles.check} aria-hidden="true" data-checked={checked || undefined}>
                        {checked && <svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" /></svg>}
                      </span>
                    )}
                    {option.icon}
                    <span>{option.label}</span>
                  </span>
                  {option.trailing && <span className={styles.trailing}>{option.trailing}</span>}
                </div>
              </li>
            )
          })}
        </ul>,
        target
      )}
    </div>
  )
}
