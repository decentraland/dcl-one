import type { MouseEventHandler, ReactNode } from 'react'
import styles from './Chip.module.css'
import creatorStyles from './CreatorChip.module.css'
import removableStyles from './RemovableChip.module.css'

export type ChipProps = {
  label: string
  /** Drawn before the label. */
  icon?: ReactNode
  /** The orange look, reported as `aria-pressed`. */
  selected?: boolean
  /**
   * `light` is an off-white box, 42px high, for a breadcrumb of filters. `dark` is a translucent
   * 40px pill for a row of categories over a dark page. `filter` is Figma's filter-chip: an active
   * filter in a web results bar, a small translucent pill in sentence case, removed whole.
   */
  variant?: 'light' | 'dark' | 'filter'
  onClick?: () => void
  /** Adds a clear button after the label. Its outline and glyph are drawn for a `selected` chip. */
  onClear?: () => void
  /** The clear button's accessible name. */
  clearLabel?: string
  /** The clear button's glyph, 10px. A cross by default. */
  clearIcon?: ReactNode
  /** The whole chip is one removal action, without a separate category toggle. */
  clearOnly?: boolean
}

const cross = (
  <svg width={10} height={10} viewBox="0 0 10 10" fill="none" focusable="false" aria-hidden="true">
    <path d="M1 1l8 8M9 1L1 9" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" />
  </svg>
)

/**
 * A filter chip: a toggle with an optional icon, and an optional clear button beside it. The chip
 * is two native buttons, so clearing a filter is reachable on its own.
 */
export function Chip({
  label,
  icon,
  selected = false,
  variant = 'light',
  onClick,
  onClear,
  clearLabel = 'Clear',
  clearOnly = false,
  clearIcon = cross
}: ChipProps) {
  const classes = [styles.root, variant === 'dark' && styles.dark, variant === 'filter' && styles.filter, selected && styles.selected]
    .filter(Boolean)
    .join(' ')
  if (clearOnly) {
    return (
      <button type="button" className={`${classes} ${styles.clearOnly}`} onClick={onClear} aria-label={clearLabel}>
        {icon}
        <span className={styles.label}>{label}</span>
        {clearIcon}
      </button>
    )
  }
  return (
    <span className={classes}>
      <button type="button" className={styles.main} aria-pressed={selected} onClick={onClick}>
        {icon}
        <span className={styles.label}>{label}</span>
      </button>
      {onClear != null && (
        <button type="button" className={styles.clear} aria-label={clearLabel} onClick={onClear}>
          {clearIcon}
        </button>
      )}
    </span>
  )
}

export type CreatorChipProps = {
  label: ReactNode;
  variant?: 'filled' | 'outlined';
  size?: 'small' | 'medium';
  icon?: ReactNode;
  // With a handler the chip is a button; without one it is static text.
  onClick?: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  className?: string;
  title?: string;
  'aria-label'?: string;
  'aria-pressed'?: boolean;
};

export function CreatorChip({
  label,
  variant = 'filled',
  size = 'medium',
  icon,
  onClick,
  disabled = false,
  className,
  title,
  'aria-label': ariaLabel,
  'aria-pressed': ariaPressed,
}: CreatorChipProps) {
  const content = (
    <>
      {icon ? (
        <span
          className={creatorStyles.icon}
          aria-hidden="true"
        >
          {icon}
        </span>
      ) : null}
      <span className={creatorStyles.label}>{label}</span>
    </>
  );
  const classes =
    creatorStyles.root + (onClick ? ' ' + creatorStyles.action : '') + (className ? ' ' + className : '');

  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        data-variant={variant}
        data-size={size}
        title={title}
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        disabled={disabled}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }
  return (
    <span
      className={classes}
      data-variant={variant}
      data-size={size}
      title={title}
      aria-label={ariaLabel}
    >
      {content}
    </span>
  );
}

export type RemovableChipProps = {
  label: ReactNode
  /** Names which value the button removes. */
  removeLabel: string
  onRemove: MouseEventHandler<HTMLButtonElement>
  removeIcon?: ReactNode
  className?: string
  labelClassName?: string
  removeButtonClassName?: string
}

/** A static selected value with a separate removal action. */
export function RemovableChip({
  label,
  removeLabel,
  onRemove,
  removeIcon = cross,
  className,
  labelClassName,
  removeButtonClassName
}: RemovableChipProps) {
  return (
    <div className={[removableStyles.root, className].filter(Boolean).join(' ')}>
      <div
        className={[removableStyles.label, labelClassName].filter(Boolean).join(' ')}
        title={typeof label === 'string' ? label : undefined}
      >
        {label}
      </div>
      <button
        type="button"
        className={[removableStyles.remove, removeButtonClassName].filter(Boolean).join(' ')}
        aria-label={removeLabel}
        onClick={onRemove}
      >
        {removeIcon}
      </button>
    </div>
  )
}
