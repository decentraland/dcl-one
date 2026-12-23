import type { CSSProperties, ReactNode } from 'react'
import styles from './Chip.module.css'

export type ChipProps = {
  label: string
  /** Drawn before the label. */
  icon?: ReactNode
  /** The selected look (orange, or snow on a `pill-text`), reported as `aria-pressed`. */
  selected?: boolean
  /**
   * `light` is an off-white box, 42px high, for a breadcrumb of filters. `dark` is a translucent
   * 40px pill for a row of categories over a dark page. `filter` is Figma's filter-chip: an active
   * filter in a web results bar, a small translucent pill in sentence case, removed whole. `pill` is
   * Figma's pill-icon-text (product=explorer, md): a 40px pill with a 24px icon before a button/md
   * label, orange while selected. `pill-text` is Figma's pill-text (product=web, filled): a row of
   * filters on a web page, the selected one in Neutrals/Snow.
   */
  variant?: 'light' | 'dark' | 'filter' | 'pill' | 'pill-text'
  /** Drawn after the label, such as a CountBadge. With `announce`, its count joins the chip's accessible name. Not drawn with `clearOnly`. */
  badge?: ReactNode
  /** Set on the toggle button, which `clearOnly` does not have. */
  'data-testid'?: string
  /**
   * `plain` draws the `dark` pill's label as it is written, at 18px, with 14px a side: a row of
   * categories with no icons. `caps`, the default, is the small capitals. The other variants keep
   * their own label whatever this says.
   */
  labelStyle?: 'caps' | 'plain'
  onClick?: () => void
  /** Adds a clear button after the label. Its outline and glyph are drawn for a `selected` chip. */
  onClear?: () => void
  /** The clear button's accessible name. */
  clearLabel?: string
  /** The clear button's glyph, 10px. A cross by default. */
  clearIcon?: ReactNode
  /** The whole chip is one removal action, without a separate category toggle. */
  clearOnly?: boolean
  /**
   * `campaign` draws the label in a campaign's gradient, as TabsBar's campaign tab does: `accentColors`, or the rainbow.
   * `holidays` rings a selected chip in a candy cane's moving stripes.
   */
  accent?: 'campaign' | 'holidays'
  /** The campaign's two colours (`#rrggbb`); anything else gives the rainbow. */
  accentColors?: readonly [string, string]
}

const HEX = /^#[0-9a-f]{6}$/i

function campaignGradient(accent: ChipProps['accent'], colors: ChipProps['accentColors']): CSSProperties | undefined {
  const [from, to] = colors ?? []
  if (accent !== 'campaign' || !from || !to || !HEX.test(from) || !HEX.test(to)) return undefined
  return { '--chip-campaign-gradient': `linear-gradient(90deg, ${from}, ${to}, ${from})` } as CSSProperties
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
  labelStyle = 'caps',
  onClick,
  onClear,
  clearLabel = 'Clear',
  clearOnly = false,
  clearIcon = cross,
  accent,
  accentColors,
  badge,
  'data-testid': testId
}: ChipProps) {
  const classes = [styles.root, variant === 'dark' && styles.dark, variant === 'filter' && styles.filter, variant === 'pill' && styles.pill, variant === 'pill-text' && styles.pillText, variant === 'dark' && labelStyle === 'plain' && styles.plain, selected && styles.selected, accent === 'campaign' && styles.campaign, accent === 'holidays' && styles.holidays]
    .filter(Boolean)
    .join(' ')
  const style = campaignGradient(accent, accentColors)
  // pill-icon-text holds its icon in a 24px box, 8px from the start, whatever the icon's own size.
  const iconSlot = variant === 'pill-text' && icon != null ? <span className={styles.icon}>{icon}</span> : icon
  if (clearOnly) {
    return (
      <button type="button" className={`${classes} ${styles.clearOnly}`} style={style} onClick={onClear} aria-label={clearLabel} data-accent={accent}>
        {icon}
        <span className={styles.label}>{label}</span>
        {clearIcon}
      </button>
    )
  }
  return (
    <span className={classes} style={style} data-accent={accent}>
      <button type="button" className={styles.main} aria-pressed={selected} onClick={onClick} data-testid={testId}>
        {iconSlot}
        <span className={styles.label}>{label}</span>
        {badge != null && <> {badge}</>}
      </button>
      {onClear != null && (
        <button type="button" className={styles.clear} aria-label={clearLabel} onClick={onClear}>
          {clearIcon}
        </button>
      )}
    </span>
  )
}
