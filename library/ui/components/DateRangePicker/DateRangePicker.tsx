import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { GeneralCalendar, GeneralDownArrow } from '../../foundations/icons/general'
import { Button } from '../Button/Button'
import styles from './DateRangePicker.module.css'

export type DateRange = { start: string; end: string }
export type DateRangePreset = { id: string; label: string; range: DateRange }
export type DateRangeLabels = {
  previousMonth: string
  nextMonth: string
  custom: string
  apply: string
  cancel: string
}

const defaults: DateRangeLabels = {
  previousMonth: 'Previous month',
  nextMonth: 'Next month',
  custom: 'Custom',
  apply: 'Apply',
  cancel: 'Cancel'
}
const DAY = 86_400_000
const parse = (value: string) => new Date(`${value}T00:00:00Z`)
const iso = (value: Date) => value.toISOString().slice(0, 10)
const moveMonth = (value: string, delta: number) => {
  const month = parse(value)
  month.setUTCDate(1)
  month.setUTCMonth(month.getUTCMonth() + delta)
  return iso(month)
}

export function DateCalendarDay({
  date,
  name,
  selected,
  endpoint,
  inRange,
  disabled,
  onPick
}: {
  date: string
  name: string
  selected: boolean
  endpoint?: 'start' | 'end' | 'both'
  inRange: boolean
  disabled?: boolean
  onPick: (date: string) => void
}) {
  return (
    <button type="button" className={styles.day} aria-label={name} aria-pressed={selected} data-endpoint={endpoint} disabled={disabled} data-in-range={inRange || undefined} onClick={() => onPick(date)}>
      {parse(date).getUTCDate()}
    </button>
  )
}

export function DatePresetItem({ selected, children, onClick }: { selected?: boolean; children: ReactNode; onClick: () => void }) {
  return <button type="button" className={styles.preset} aria-pressed={selected || false} onClick={onClick}>{children}</button>
}

export function DateRangeTrigger({
  expanded,
  controls,
  children,
  triggerRef,
  onClick
}: {
  expanded: boolean
  controls: string
  children: ReactNode
  triggerRef?: React.Ref<HTMLButtonElement>
  onClick: () => void
}) {
  return (
    <button ref={triggerRef} type="button" className={styles.trigger} aria-expanded={expanded} aria-controls={expanded ? controls : undefined} onClick={onClick}>
      <GeneralCalendar size={18} aria-hidden="true" />
      <span>{children}</span>
      <GeneralDownArrow className={styles.triggerChevron} size={18} aria-hidden="true" />
    </button>
  )
}

type PickerProps = {
  /** Date-only ISO strings (YYYY-MM-DD). The start and end are inclusive. */
  value: DateRange
  onApply: (range: DateRange) => void
  onCancel: () => void
  min?: string
  max?: string
  presets?: readonly DateRangePreset[]
  locale?: string
  labels?: DateRangeLabels
  theme?: 'dark' | 'light'
}

function Month({
  first,
  draft,
  min,
  max,
  locale,
  onPick
}: {
  first: string
  draft: DateRange
  min?: string
  max?: string
  locale?: string
  onPick: (date: string) => void
}) {
  const start = parse(first)
  const offset = (start.getUTCDay() + 6) % 7
  const days = (parse(moveMonth(first, 1)).getTime() - start.getTime()) / DAY
  const heading = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' })
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })
  const full = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: 'UTC' })
  return (
    <div className={styles.month}>
      <p className={styles.monthName}>{heading.format(start)}</p>
      <div className={styles.days}>
        {Array.from({ length: 7 }, (_, index) => {
          const title = weekday.format(new Date(Date.UTC(2024, 0, index + 1)))
          return <span key={index} className={styles.weekday}>{title}</span>
        })}
        {Array.from({ length: offset }, (_, index) => <span key={`empty-${index}`} aria-hidden="true" />)}
        {Array.from({ length: days }, (_, index) => {
          const current = new Date(start.getTime() + index * DAY)
          const date = iso(current)
          return (
            <DateCalendarDay key={date} date={date} name={full.format(current)}
              selected={date === draft.start || date === draft.end}
              endpoint={
                date === draft.start ? (date === draft.end ? 'both' : 'start') : date === draft.end ? 'end' : undefined
              }
              inRange={date >= draft.start && date <= draft.end}
              disabled={Boolean((min && date < min) || (max && date > max))}
              onPick={onPick}
            />
          )
        })}
      </div>
    </div>
  )
}

export function DateRangePicker({
  value,
  onApply,
  onCancel,
  min,
  max,
  presets = [],
  locale,
  labels = defaults,
  theme = 'dark',
  compact = false
}: PickerProps & { compact?: boolean }) {
  const [draft, setDraft] = useState(value)
  const [choosingEnd, setChoosingEnd] = useState(false)
  const [month, setMonth] = useState(() => moveMonth(value.end, compact ? 0 : -1))
  const [custom, setCustom] = useState(!compact || presets.length === 0)
  const cancel = () => {
    setDraft(value)
    setChoosingEnd(false)
    setMonth(moveMonth(value.end, compact ? 0 : -1))
    setCustom(!compact || presets.length === 0)
    onCancel()
  }
  const next = moveMonth(month, 1)
  const lastVisible = compact ? month : next
  const format = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' })
  const pick = (date: string) => {
    if (choosingEnd) {
      setDraft(date < draft.start ? { start: date, end: draft.start } : { start: draft.start, end: date })
      setChoosingEnd(false)
    } else {
      setDraft({ start: date, end: date })
      setChoosingEnd(true)
    }
  }
  const usable = (range: DateRange) => (!min || range.start >= min) && (!max || range.end <= max)
  const choosePreset = (range: DateRange) => {
    if (!usable(range)) return
    if (compact) {
      onApply(range)
    } else {
      setDraft(range)
      setChoosingEnd(false)
      setMonth(moveMonth(range.end, -1))
    }
  }
  return (
    <div className={styles.picker} data-theme={theme} data-compact={compact || undefined}>
      {presets.length > 0 && (!compact || !custom) && (
        <div className={styles.presets}>
          {presets.filter(({ range }) => usable(range)).map(({ id, label, range }) => (
            <DatePresetItem key={id} selected={range.start === draft.start && range.end === draft.end} onClick={() => choosePreset(range)}>{label}</DatePresetItem>
          ))}
          {compact && <DatePresetItem onClick={() => setCustom(true)}>{labels.custom}</DatePresetItem>}
        </div>
      )}
      {custom && (
        <>
          <div className={styles.calendar}>
            <button type="button" className={styles.previous} aria-label={labels.previousMonth} disabled={Boolean(min && month <= moveMonth(min, 0))} onClick={() => setMonth(moveMonth(month, -1))}>‹</button>
            <Month first={month} draft={draft} min={min} max={max} locale={locale} onPick={pick} />
            {!compact && <Month first={next} draft={draft} min={min} max={max} locale={locale} onPick={pick} />}
            <button type="button" className={styles.next} aria-label={labels.nextMonth} disabled={Boolean(max && lastVisible >= moveMonth(max, 0))} onClick={() => setMonth(next)}>›</button>
          </div>
          <div className={styles.footer}>
            <span aria-live="polite">{format.formatRange(parse(draft.start), parse(draft.end))}</span>
            <Button size="sm" variant={theme === 'light' ? 'outlineOnLight' : 'outline'} onClick={cancel}>{labels.cancel}</Button>
            <Button size="sm" variant={theme === 'light' ? 'secondary' : 'primary'} disabled={choosingEnd || !usable(draft)} onClick={() => onApply(draft)}>{labels.apply}</Button>
          </div>
        </>
      )}
    </div>
  )
}

export function DateRangePickerMobile(props: PickerProps) {
  return <DateRangePicker {...props} compact />
}

export function DateRangeDropdown({
  triggerLabel,
  compact,
  ...picker
}: PickerProps & { triggerLabel: string; compact?: boolean }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const narrow = useMediaQuery('(max-width: 767px)')
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => {
    setOpen(false)
    trigger.current?.focus()
  }
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return (
    <div ref={root} className={styles.dropdown} data-theme={picker.theme ?? 'dark'} onKeyDown={(event) => {
      if (open && event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      }
    }}>
      <DateRangeTrigger triggerRef={trigger} expanded={open} controls={id} onClick={() => setOpen(!open)}>{triggerLabel}</DateRangeTrigger>
      {open && (
        <div id={id} className={styles.popover}>
          <DateRangePicker {...picker} compact={compact ?? narrow} onCancel={() => { close(); picker.onCancel() }} onApply={(range) => { close(); picker.onApply(range) }} />
        </div>
      )}
    </div>
  )
}
