import type { CSSProperties, HTMLAttributes, ReactNode } from 'react'
import styles from './ProgressBar.module.css'

type ProgressBarName =
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-label'?: string; 'aria-labelledby': string }

type ProgressBarBase = Omit<
  HTMLAttributes<HTMLDivElement>,
  'children' | 'role' | 'aria-valuemin' | 'aria-valuemax' | 'aria-valuenow' | 'aria-valuetext'
> &
  ProgressBarName & {
    /** The track's height: `md` 10px (the default), `sm` 8px (an offer's claimed stock). */
    size?: 'sm' | 'md'
  }

/** Progress whose share is known: the fill stands for it, and assistive technology reads the value. */
type DeterminateProgressBarProps = ProgressBarBase & {
  indeterminate?: false
  /** The progress made, from 0 to `max`. A value outside that range is drawn and reported at its end. */
  value: number
  max?: number
  /**
   * The drawn share of the track, from 0 to 1, for a scale that is not linear. Defaults to
   * `value / max`. The reported value stays `value`.
   */
  fraction?: number
  /** Replaces the bare number for assistive technology, such as "1 of 3 steps". */
  'aria-valuetext'?: string
  /** Text shown after the track, such as "1/3". It is not announced: say it in `aria-valuetext`. */
  valueLabel?: ReactNode
  /** With it, a full bar shows the check mark and this text in place of the track. */
  completedLabel?: ReactNode
}

/**
 * Work whose duration is unknown (a purchase confirming, say): a band of the fill slides along the track, standing
 * still with reduced motion, and no value is reported.
 */
type IndeterminateProgressBarProps = ProgressBarBase & {
  indeterminate: true
  value?: never
  max?: never
  fraction?: never
  'aria-valuetext'?: never
  /** Text shown after the track, such as "1/3" for the first of three steps. It is not announced: say it beside the bar. */
  valueLabel?: ReactNode
  completedLabel?: never
}

export type ProgressBarProps = DeterminateProgressBarProps | IndeterminateProgressBarProps

const clamp = (value: number, max: number) => (Number.isFinite(value) ? Math.min(Math.max(value, 0), max) : 0)

/**
 * How much of a task is done. The root is the `progressbar`, so it needs a name (`aria-label` or
 * `aria-labelledby`); `aria-valuetext` replaces the bare number for assistive technology. `indeterminate`
 * says work is under way without saying how much: the root then carries no value.
 */
export function ProgressBar(props: ProgressBarProps) {
  if (props.indeterminate) {
    const { indeterminate, valueLabel, size = 'md', className, ...rest } = props
    return (
      <div
        {...rest}
        role="progressbar"
        data-size={size === 'sm' ? 'sm' : undefined}
        data-indeterminate={indeterminate ? '' : undefined}
        className={[styles.root, className].filter(Boolean).join(' ')}
      >
        <span className={styles.track}>
          <span className={styles.band} />
        </span>
        {valueLabel !== undefined && <span className={styles.value}>{valueLabel}</span>}
      </div>
    )
  }
  const {
    indeterminate,
    value,
    max = 100,
    fraction,
    valueLabel,
    completedLabel,
    size = 'md',
    className,
    style,
    ...rest
  } = props
  const top = max > 0 && Number.isFinite(max) ? max : 100
  const now = clamp(value, top)
  const share = clamp(fraction ?? now / top, 1)
  const completed = completedLabel !== undefined && now >= top
  return (
    <div
      {...rest}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={top}
      aria-valuenow={now}
      data-size={size === 'sm' ? 'sm' : undefined}
      data-indeterminate={indeterminate ? '' : undefined}
      className={[styles.root, className].filter(Boolean).join(' ')}
      style={{ ...style, '--progress-bar-share': `${share * 100}%` } as CSSProperties}
    >
      {completed ? (
        <span className={styles.completed}>
          <svg className={styles.check} viewBox="0 0 9 6" aria-hidden="true" focusable="false">
            <path d="M0 3.8 2.06 6 8.48 0" />
          </svg>
          {completedLabel}
        </span>
      ) : (
        <>
          <span className={styles.track}>
            <span className={styles.fill} />
          </span>
          {valueLabel !== undefined && <span className={styles.value}>{valueLabel}</span>}
        </>
      )}
    </div>
  )
}
