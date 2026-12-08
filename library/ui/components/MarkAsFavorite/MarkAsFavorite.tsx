import type { ButtonHTMLAttributes } from 'react'
import { GeneralFavorites } from '../../foundations/icons/general'
import styles from './MarkAsFavorite.module.css'

export type MarkAsFavoriteSize = 'xl' | 'lg' | 'md' | 'sm'

export type MarkAsFavoriteProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'aria-pressed' | 'aria-label' | 'disabled'
> & {
  /** The action and its subject, localized by the caller; include the count when one is shown beside the heart. */
  'aria-label': string
  /** Whether the item is in the user's favorites (Figma `Selected`: a Primary fill inside the Snow outline). */
  selected: boolean
  /** Heart size: xl 32px, lg 26px (the default), md 20px, sm 16px. */
  size?: MarkAsFavoriteSize
  /**
   * `desktop` hugs the heart; `mobile` pads it to a touch target (xl 56, lg 52, md 48px; sm keeps 16px with a 44px
   * invisible hit area) and drops the hover look; `responsive` is mobile below 768px or with a coarse pointer.
   */
  viewport?: 'desktop' | 'mobile' | 'responsive'
  /** The item cannot be favorited (Figma `Blocked`): a crossed heart, and the button is disabled. */
  blocked?: boolean
  /** A request is running: the button is disabled and keeps showing the state it holds. */
  busy?: boolean
}

const glyphSize: Record<MarkAsFavoriteSize, number> = { xl: 32, lg: 26, md: 20, sm: 16 }

/** The favorite toggle (heart). The caller owns the saved state, the request and any count or error message. */
export function MarkAsFavorite({
  selected,
  size = 'lg',
  viewport = 'desktop',
  blocked = false,
  busy = false,
  className,
  type = 'button',
  ...rest
}: MarkAsFavoriteProps) {
  const px = glyphSize[size]
  return (
    <button
      {...rest}
      type={type}
      className={[styles.root, className].filter(Boolean).join(' ')}
      aria-pressed={selected}
      aria-busy={busy || undefined}
      disabled={blocked || busy}
      data-size={size}
      data-viewport={viewport}
      data-state={blocked ? 'blocked' : selected ? 'selected' : 'default'}
    >
      <span className={styles.glyph} aria-hidden="true">
        <GeneralFavorites size={px} focusable="false" />
        {blocked && (
          <svg className={styles.slash} width={px} height={px} viewBox="0 0 24 24" fill="none" focusable="false">
            <path stroke="currentColor" strokeWidth="2" strokeLinecap="round" d="M21.5 2.5 2.5 21.5" />
          </svg>
        )}
      </span>
    </button>
  )
}
