import type { CSSProperties, HTMLAttributes } from 'react'
import styles from './Spinner.module.css'

type RingSpinner = {
  /** `dark` draws the track for a light surface, `light` for a dark one (Figma "Property 1"). */
  variant?: 'dark' | 'light'
  size?: 16 | 20 | 24 | 30 | 40
}

type HudSpinner = {
  /**
   * The Explorer HUD's rings, for dark surfaces. `thin`: a faint track a tenth of its size thick and a rounded
   * arc in the primary colour. `thick`: the Figma ring stroked on the edge of its box, so it spills half its
   * stroke past the size. `chase`: no track; an arc grows to a circle, its tail chases its head, and it turns
   * orange, ruby and purple, a second each.
   */
  variant: 'thin' | 'thick' | 'chase'
  /** The ring's diameter in px. Without it the ring is 28 px. */
  size?: number
}

type ArcSpinner = {
  /** An untracked arc. `wideArc` grows and shrinks as it turns. */
  variant: 'arc' | 'wideArc'
  size?: number
}

export type SpinnerProps = (RingSpinner | HudSpinner | ArcSpinner) & {
  label?: string
  role?: HTMLAttributes<HTMLSpanElement>['role']
} & Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'role'>

function sized(style: CSSProperties | undefined, size: number | undefined): CSSProperties | undefined {
  return size === undefined ? style : { ...style, width: size, height: size }
}

export function Spinner({ variant = 'dark', size, label = 'Loading', className, style, role, ...rest }: SpinnerProps) {
  const classes = [styles.root, styles[variant], className].filter(Boolean).join(' ')
  const arcOnly = variant === 'arc' || variant === 'wideArc'
  const announced = arcOnly || variant === 'thin' || variant === 'thick' || variant === 'chase'
  const named = { role: role ?? (announced ? 'status' : 'progressbar'), 'aria-label': label, ...rest, className: classes } as const
  if (arcOnly)
    return (
      <span {...named} style={sized(style, size)}>
        <svg viewBox="0 0 50 50" width={size ?? 28} height={size ?? 28} aria-hidden="true">
          <circle
            className={styles.arcStroke}
            cx="25"
            cy="25"
            r={variant === 'wideArc' ? 22.955 : 20}
            fill="none"
            strokeWidth={variant === 'wideArc' ? 4.091 : 4}
            strokeLinecap={variant === 'wideArc' ? 'butt' : 'round'}
            strokeDasharray="90 160"
          />
        </svg>
      </span>
    )
  if (variant === 'thin')
    return (
      <span {...named} style={sized(style, size)}>
        <svg viewBox="0 0 50 50" aria-hidden="true">
          <circle className={styles.thinTrack} cx="25" cy="25" r="20" fill="none" strokeWidth="5" />
          <circle
            className={styles.arcStroke}
            cx="25"
            cy="25"
            r="20"
            fill="none"
            strokeWidth="5"
            strokeLinecap="round"
            strokeDasharray="90 160"
          />
        </svg>
      </span>
    )
  if (variant === 'thick')
    return (
      <span {...named} style={sized(style, size)}>
        {/* The 64px ring: radius 32 on the box's edge, an 8.53 stroke spilling 4.27 past it. */}
        <svg viewBox="-4.2667 -4.2667 72.5333 72.5333" aria-hidden="true">
          <circle className={styles.thickTrack} cx="32" cy="32" r="32" fill="none" strokeWidth="8.5333" />
          <path className={styles.arcStroke} d="M32 0A32 32 0 0 1 64 32" fill="none" strokeWidth="8.5333" strokeLinecap="round" />
        </svg>
      </span>
    )
  if (variant === 'chase')
    return (
      <span {...named} style={sized(style, size)}>
        <svg viewBox="0 0 50 50" aria-hidden="true">
          <circle className={styles.chaseArc} cx="25" cy="25" r="20" fill="none" strokeWidth="4" strokeLinecap="round" pathLength="100" />
        </svg>
      </span>
    )
  return <span {...named} data-size={size ?? 30} style={style} />
}
