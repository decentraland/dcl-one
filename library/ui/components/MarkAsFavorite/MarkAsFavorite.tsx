import { useState, type ButtonHTMLAttributes } from 'react'
import { GeneralFavoritesBlocked } from '../../foundations/icon-additions'
import { GeneralFavorites } from '../../foundations/icons/general'
import styles from './MarkAsFavorite.module.css'

export type MarkAsFavoriteSize = 'xl' | 'lg' | 'md' | 'sm'

export type MarkAsFavoriteViewport = 'desktop' | 'mobile' | 'responsive'

type MarkAsFavoriteBaseProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'aria-pressed' | 'aria-label' | 'disabled'
> & {
  /** The action and its subject, localized by the caller; include the count when one is shown beside the heart. */
  'aria-label': string
  /** Whether the item is in the user's favorites (Figma `Selected`). */
  selected: boolean
  /**
   * A request is running: `aria-busy` and `aria-disabled`, a press does nothing, and it keeps the focus and the state it
   * shows, so a keyboard user hears the new state when the caller updates `selected`.
   */
  busy?: boolean
}

export type MarkAsFavoriteHeartProps = MarkAsFavoriteBaseProps & {
  count?: never
  theme?: never
  locale?: never
  /** Heart size: xl 32px, lg 26px (the default), md 20px, sm 16px. */
  size?: MarkAsFavoriteSize
  /**
   * `desktop` hugs the heart; `mobile` pads it to a touch target (xl 56, lg 52, md 48px; sm keeps 16px with a 44px
   * invisible hit area) and drops the hover look; `responsive` is mobile below 768px or with a coarse pointer.
   */
  viewport?: MarkAsFavoriteViewport
  /**
   * The item cannot be favorited (Figma `Blocked`): the favorites-blocked glyph, `aria-disabled` and no `aria-pressed`.
   * It stays in the tab order so its label is announced, and a press does nothing.
   */
  blocked?: boolean
}

export type MarkAsFavoriteCounterSize = 'md' | 'sm'

export type MarkAsFavoriteCounterTheme = 'light' | 'dark'

/** Figma `favorite-counter`: the heart and its count in a pill. */
export type MarkAsFavoriteCounterProps = MarkAsFavoriteBaseProps & {
  /** How many users saved the item; from 1,000 it is compacted (1.2K). Not a non-negative safe integer: not drawn. */
  count: number
  /** md: 40px tall, 20px heart (the default); sm: 24px tall, 16px heart. */
  size?: MarkAsFavoriteCounterSize
  /** light (the default): a White pill; dark: a translucent pill for dark surfaces. */
  theme?: MarkAsFavoriteCounterTheme
  /** BCP 47 locale for the count; an invalid one falls back to en-US. */
  locale?: string
  viewport?: never
  blocked?: never
}

export type MarkAsFavoriteProps = MarkAsFavoriteHeartProps | MarkAsFavoriteCounterProps

const glyphSize: Record<MarkAsFavoriteSize, number> = { xl: 32, lg: 26, md: 20, sm: 16 }

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function numberFormat(locale: string | undefined, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  try {
    return new Intl.NumberFormat(locale, options)
  } catch {
    return new Intl.NumberFormat('en-US', options)
  }
}

/** The count as shown: grouped below 1,000, compact (1.2K) from there. */
export function formatFavoriteCount(count: number, locale?: string): string {
  return count < 1000
    ? numberFormat(locale, {}).format(count)
    : numberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(count)
}

/**
 * The favorite toggle (heart), or with `count` the favorite counter pill. The caller owns the saved state, the request
 * and any error message.
 */
export function MarkAsFavorite(props: MarkAsFavoriteProps) {
  return props.count === undefined ? <Heart {...props} /> : <Counter {...props} />
}

function handleClick(inert: boolean, onClick: MarkAsFavoriteBaseProps['onClick']): MarkAsFavoriteBaseProps['onClick'] {
  return (event) => {
    // Not native `disabled`: that would drop the focus to the body while a request runs.
    if (inert) {
      event.preventDefault()
      return
    }
    onClick?.(event)
  }
}

function Heart({
  selected,
  size = 'lg',
  viewport = 'desktop',
  blocked = false,
  busy = false,
  className,
  type = 'button',
  onClick,
  ...rest
}: MarkAsFavoriteHeartProps) {
  const px = glyphSize[size]
  const inert = blocked || busy
  return (
    <button
      {...rest}
      type={type}
      className={[styles.root, className].filter(Boolean).join(' ')}
      aria-pressed={blocked ? undefined : selected}
      aria-busy={busy || undefined}
      aria-disabled={inert || undefined}
      onClick={handleClick(inert, onClick)}
      data-size={size}
      data-viewport={viewport}
      data-state={blocked ? 'blocked' : selected ? 'selected' : 'default'}
    >
      <span className={styles.glyph} aria-hidden="true">
        {blocked ? (
          <GeneralFavoritesBlocked size={px} focusable="false" />
        ) : (
          <GeneralFavorites size={px} focusable="false" />
        )}
      </span>
    </button>
  )
}

type Shown = { count: number; trend: 'up' | 'down' | undefined; change: number }

function Counter({
  selected,
  count,
  size = 'md',
  theme = 'light',
  locale,
  busy = false,
  className,
  type = 'button',
  onClick,
  ...rest
}: MarkAsFavoriteCounterProps) {
  // The previous count, so a change animates up or down; the first render has no trend.
  const [shown, setShown] = useState<Shown>({ count, trend: undefined, change: 0 })
  if (!Object.is(shown.count, count)) {
    const trend = isCount(count) && isCount(shown.count) ? (count > shown.count ? 'up' : 'down') : undefined
    setShown({ count, trend, change: shown.change + 1 })
  }
  return (
    <button
      {...rest}
      type={type}
      className={[styles.counter, className].filter(Boolean).join(' ')}
      aria-pressed={selected}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={handleClick(busy, onClick)}
      data-size={size}
      data-theme={theme}
      data-state={selected ? 'selected' : 'default'}
    >
      <span className={styles.glyph} aria-hidden="true">
        <GeneralFavorites size={size === 'md' ? 20 : 16} focusable="false" />
      </span>
      {isCount(count) && (
        <span className={styles.count} aria-hidden="true">
          <span key={shown.change} className={styles.digits} data-trend={shown.trend}>
            {formatFavoriteCount(count, locale)}
          </span>
        </span>
      )}
    </button>
  )
}
