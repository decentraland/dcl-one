import type { InputHTMLAttributes, KeyboardEvent, ReactNode } from 'react'
import styles from './SearchBar.module.css'

export type SearchBarProps = {
  label: string
  value: string
  onValueChange: (value: string) => void
  /** Shows a clear button while the field has a value. */
  onClear?: () => void
  clearLabel?: string
  /** Class of the field itself; `className` styles the box around it. */
  inputClassName?: string
  /** A visual before the field, such as a magnifier. The `hud` field sizes it: 15px, or 19 by 18px when light. */
  leading?: ReactNode
  /** What the clear button draws. Defaults to a multiplication sign, or Figma's clear disc on the web field. */
  clearIcon?: ReactNode
  /**
   * `web` is Figma's searchbar-semi-transparent (product=web), size md: a box whose whole area focuses the input,
   * with Figma's clear button, and Escape empties it while it has a value and a clear handler.
   * Not in Figma: `hud` is the Explorer HUD's field: a pill whose whole box focuses the input, in a `dark` or a
   * `light` `variant` and an `md` or a 36px `sm` `fieldSize`. `pill` is the Sites field
   * with a black wash and room for its leading icon. `semiTransparent` is Figma's searchbar-semi-transparent
   * (product=web) as the Shop's results bar draws it: 48px, with a 30px leading icon.
   */
  appearance?: 'default' | 'hud' | 'pill' | 'semiTransparent' | 'web'
  /** `hud` only. `light` is an off-white field with dark ink. */
  variant?: 'dark' | 'light'
  /** `hud` only. `sm` is a 36px field as wide as its container. */
  fieldSize?: 'md' | 'sm'
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'aria-label'>

/** Figma's CTAX: a white-20 disc with a white cross, 24px. */
function WebClearIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" fill="none" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="12" fill="currentColor" fillOpacity="0.2" />
      <path d="M15.53 8.47l-7.06 7.06M15.53 15.53L8.47 8.47" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

/** A search field with an optional clear button, as decentraland.org's blog search draws it. */
export function SearchBar({
  label,
  value,
  onValueChange,
  onClear,
  clearLabel = 'Clear search',
  className,
  inputClassName,
  leading,
  clearIcon,
  appearance = 'default',
  variant = 'dark',
  fieldSize = 'md',
  onKeyDown,
  ...input
}: SearchBarProps) {
  const hud = appearance === 'hud'
  const web = appearance === 'web'
  const Root = hud || web ? 'label' : 'div'
  // What `type="search"` did on the web: Escape empties a field that has a value. The HUD leaves Escape to the
  // session, which blurs the field.
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(event)
    // A key of an IME composition (Chromium reports its last keydown as keyCode 229) belongs to the composition.
    const composing = event.nativeEvent.isComposing || event.keyCode === 229
    if (web && !composing && !event.defaultPrevented && event.key === 'Escape' && value && onClear) {
      event.preventDefault()
      event.stopPropagation()
      onClear()
    }
  }
  return (
    <Root
      className={[hud ? styles.hud : web ? styles.web : styles.root, className].filter(Boolean).join(' ')}
      data-appearance={appearance === 'pill' || appearance === 'semiTransparent' ? appearance : undefined}
      data-leading={!hud && !web && leading != null ? '' : undefined}
      data-variant={hud ? variant : undefined}
      data-size={hud ? fieldSize : undefined}
    >
      {leading != null && (
        <span className={hud ? styles.hudLeading : web ? styles.webLeading : styles.leading} aria-hidden="true">
          {leading}
        </span>
      )}
      <input
        autoComplete="off"
        {...input}
        type="text"
        className={[hud ? styles.hudInput : web ? styles.webInput : styles.input, inputClassName]
          .filter(Boolean)
          .join(' ')}
        aria-label={label}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        onKeyDown={web || onKeyDown ? handleKeyDown : undefined}
      />
      {onClear && value && (
        <button
          type="button"
          className={hud ? styles.hudClear : web ? styles.webClear : styles.clear}
          onClick={(event) => {
            onClear()
            // The web field keeps the caret, as the native search field's cancel did.
            if (web) event.currentTarget.parentElement?.querySelector('input')?.focus()
          }}
          aria-label={clearLabel}
        >
          {clearIcon ?? (web ? <WebClearIcon /> : '×')}
        </button>
      )}
    </Root>
  )
}
