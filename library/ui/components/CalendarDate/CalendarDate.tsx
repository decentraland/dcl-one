import type { ComponentPropsWithRef } from 'react'
import styles from './CalendarDate.module.css'

export type CalendarDateProps = Omit<
  ComponentPropsWithRef<'button'>,
  'children' | 'dangerouslySetInnerHTML' | 'type'
> & {
  /** The day as the calendar names it, e.g. "Today", "Tomorrow" or "Thu, Sep 10". */
  label: string
  /** Figma's `type=today`: the gold pill, reported as the current date. */
  today?: boolean
}

/**
 * Figma's `calendar-date`: a day of the Explorer calendar's day bar, a 140px pill that opens its day.
 * `today` draws it gold with a soft glow; another day is its label alone, over the bar.
 */
export function CalendarDate({ label, today = false, className, ...props }: CalendarDateProps) {
  return (
    <button
      {...props}
      dangerouslySetInnerHTML={undefined}
      type="button"
      className={className ? `${styles.root} ${className}` : styles.root}
      data-type={today ? 'today' : 'day'}
      aria-current={today ? 'date' : undefined}
    >
      {today && <span className={styles.glow} aria-hidden="true" />}
      <span className={styles.label}>{label}</span>
    </button>
  )
}
