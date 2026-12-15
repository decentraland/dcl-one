import type { MouseEvent } from 'react'
import { MarkAsFavorite } from '../MarkAsFavorite/MarkAsFavorite'
import styles from './FavoriteCounter.module.css'

export type FavoriteCounterTheme = 'light' | 'dark'

export type FavoriteCounterSize = 'md' | 'sm'

/**
 * The count beside the heart: plain text, which a press on reaches the heart (its press area covers the pill) and which
 * assistive technology does not read: the heart's `aria-label` names it.
 */
export type FavoriteCounterCount = {
  /** The saves as shown, formatted and localized by the caller. */
  text: string
  /** A hover hint for the count. */
  title?: string
  'data-testid'?: string
}

export type FavoriteCounterProps = {
  /** The heart's action and subject, localized by the caller. */
  'aria-label': string
  /** Whether the item is in the user's favorites: the heart fills. */
  selected: boolean
  /** The heart's press, with its click: a caller inside a link or a card can stop it there. */
  onToggle: (event: MouseEvent<HTMLButtonElement>) => void
  /** The saves beside the heart. Leave it out while they are unknown: the pill shows the heart alone. */
  count?: FavoriteCounterCount
  /** `light` is the white pill (the Shop's card hover), `dark` the 10% white pill (the product page). */
  theme?: FavoriteCounterTheme
  /** md is 40px with a 20px heart and body/md-strong count; sm is 24px with a 16px heart and a 12px count. */
  size?: FavoriteCounterSize
  /** A request is running: the heart is busy and a press does nothing (see MarkAsFavorite). */
  busy?: boolean
  className?: string
}

/** Figma `favorite-counter`: the favorite heart and the item's saves in one pill. A press anywhere on it toggles the heart. */
export function FavoriteCounter({
  'aria-label': ariaLabel,
  selected,
  onToggle,
  count,
  theme = 'light',
  size = 'md',
  busy = false,
  className
}: FavoriteCounterProps) {
  return (
    <span
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-theme={theme}
      data-size={size}
      data-busy={busy || undefined}
      data-alone={count ? undefined : true}
    >
      <MarkAsFavorite
        className={styles.heart}
        aria-label={ariaLabel}
        selected={selected}
        busy={busy}
        size={size}
        onClick={onToggle}
      />
      {count && (
        <span title={count.title} data-testid={count['data-testid']} aria-hidden="true">
          {count.text}
        </span>
      )}
    </span>
  )
}
