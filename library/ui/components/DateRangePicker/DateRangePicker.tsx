import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { viewportShift } from '../../hooks/viewportShift'
import { GeneralCalendar, GeneralDownArrow } from '../../foundations/icons/general'
import { Button } from '../Button/Button'
import { WebSelect } from '../InputField/InputFieldWebControls'
import styles from './DateRangePicker.module.css'

export type DateRange = { start: string; end: string }
export type DateRangePreset = { id: string; label: string; range: DateRange }
export type DateRangeLabels = {
  previousMonth: string
  nextMonth: string
  custom: string
  apply: string
  cancel: string
  /** What a screen reader hears on entering the calendar. An English description of its keys by default. */
  keyboardHint?: string
  /** The names of the two selects that `monthSelect` shows. "Month" and "Year" by default. */
  month?: string
  year?: string
}

const defaults: Required<DateRangeLabels> = {
  previousMonth: 'Previous month',
  nextMonth: 'Next month',
  custom: 'Custom',
  apply: 'Apply',
  cancel: 'Cancel',
  keyboardHint:
    'Arrow keys move between days, Home and End to the start and end of the week, Page Up and Page Down between months, or between years with Shift.',
  month: 'Month',
  year: 'Year'
}
const DAY = 86_400_000
// The popover's distance from the viewport's edges, as the picker's width keeps it (100vw - 2 x 16px).
const GUTTER = 16
const parse = (value: string) => new Date(`${value}T00:00:00Z`)
const iso = (value: Date) => value.toISOString().slice(0, 10)
const moveMonth = (value: string, delta: number) => {
  const month = parse(value)
  month.setUTCDate(1)
  month.setUTCMonth(month.getUTCMonth() + delta)
  return iso(month)
}
const addDays = (value: string, days: number) => iso(new Date(parse(value).getTime() + days * DAY))
const clamp = (value: string, low?: string, high?: string) =>
  low && value < low ? low : high && value > high ? high : value
const lastDay = (month: string) => addDays(moveMonth(month, 1), -1)
/**
 * A range as one label, such as "Dec 11 – 13, 2026". Engines disagree on the spaces around the range separator
 * (Node writes thin spaces, Chrome plain ones, Safari adds them where the others write "11–13 dic"), so the label
 * always has one plain space on each side: a server render and its hydration read the same text in every browser.
 */
export function formatDateRange(range: DateRange, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' })
    .formatRange(parse(range.start), parse(range.end))
    .replace(/[\u2009\u202f]/g, ' ')
    .replace(/ ?([–~\uff5e]) ?/g, ' $1 ')
}
/** The first visible month for a range: the months that end on `end`, moved inside `min` and `max` when they fall outside. */
const firstMonth = (end: string, compact: boolean, min?: string, max?: string) => {
  const span = compact ? 0 : 1
  let month = moveMonth(end, -span)
  if (max && moveMonth(month, span) > max) month = moveMonth(max, -span)
  return min && month < moveMonth(min, 0) ? moveMonth(min, 0) : month
}
/** The day a calendar key moves to from `date`; weeks start on Monday. */
const keyTarget = (date: string, key: string, shift: boolean): string | undefined => {
  const weekday = (parse(date).getUTCDay() + 6) % 7
  const sameDay = (months: number) => {
    const month = moveMonth(date, months)
    return clamp(addDays(month, parse(date).getUTCDate() - 1), month, lastDay(month))
  }
  switch (key) {
    case 'ArrowLeft':
      return addDays(date, -1)
    case 'ArrowRight':
      return addDays(date, 1)
    case 'ArrowUp':
      return addDays(date, -7)
    case 'ArrowDown':
      return addDays(date, 7)
    case 'Home':
      return addDays(date, -weekday)
    case 'End':
      return addDays(date, 6 - weekday)
    case 'PageUp':
      return sameDay(shift ? -12 : -1)
    case 'PageDown':
      return sameDay(shift ? 12 : 1)
  }
}

export function DateCalendarDay({
  date,
  name,
  selected,
  endpoint,
  inRange,
  disabled,
  tabIndex,
  onPick
}: {
  date: string
  name: string
  selected: boolean
  endpoint?: 'start' | 'end' | 'both'
  inRange: boolean
  disabled?: boolean
  /** In a calendar, 0 on the one day that takes the Tab stop and -1 on the others. */
  tabIndex?: number
  onPick: (date: string) => void
}) {
  return (
    <button type="button" className={styles.day} aria-label={name} aria-pressed={selected} data-endpoint={endpoint} data-date={date} disabled={disabled} tabIndex={tabIndex} data-in-range={inRange || undefined} onClick={() => onPick(date)}>
      {parse(date).getUTCDate()}
    </button>
  )
}

export function DatePresetItem({
  selected,
  children,
  onClick,
  ref
}: {
  selected?: boolean
  children: ReactNode
  onClick: () => void
  ref?: React.Ref<HTMLButtonElement>
}) {
  return <button ref={ref} type="button" className={styles.preset} aria-pressed={selected || false} onClick={onClick}>{children}</button>
}

export function DateRangeTrigger({
  id,
  expanded,
  controls,
  children,
  iconOnMobile,
  triggerRef,
  onClick
}: {
  id?: string
  expanded: boolean
  controls: string
  children: ReactNode
  iconOnMobile?: boolean
  triggerRef?: React.Ref<HTMLButtonElement>
  onClick: () => void
}) {
  return (
    <button ref={triggerRef} id={id} type="button" className={styles.trigger} data-icon-on-mobile={iconOnMobile || undefined} aria-haspopup="dialog" aria-expanded={expanded} aria-controls={expanded ? controls : undefined} onClick={onClick}>
      <GeneralCalendar size={18} aria-hidden="true" />
      <span>{children}</span>
      <GeneralDownArrow className={styles.triggerChevron} size={18} aria-hidden="true" />
    </button>
  )
}

type MonthSelectProps =
  | {
      /**
       * A month and a year select in place of the first month's name, for a range of months too long to step through
       * with the arrows. They list the months between `min` and `max`, so both are required, and WebSelect is dark only.
       */
      monthSelect: true
      min: string
      max: string
      theme?: 'dark'
    }
  | { monthSelect?: false; min?: string; max?: string; theme?: 'dark' | 'light' }

type PickerProps = MonthSelectProps & {
  /** `shop` is the Shop's violet panel and pill, narrower and denser. It is dark: `theme` has no effect on it. */
  variant?: 'default' | 'shop'
  /** Date-only ISO strings (YYYY-MM-DD). The start and end are inclusive. */
  value: DateRange
  /** The applied days, and the id of the preset they were chosen as, if any: two presets may cover the same days. */
  onApply: (range: DateRange, presetId?: string) => void
  onCancel: () => void
  presets?: readonly DateRangePreset[]
  /**
   * The preset `value` was chosen as; an id of none of them for days picked by hand, which then stay so. Left out, a preset
   * is marked, and applied by its id, when it alone covers the days.
   */
  presetId?: string
  locale?: string
  labels?: DateRangeLabels
  /** The day the calendar opens on and the keyboard starts from, when not the end of `value` (for a value that spans far ahead). */
  openOn?: string
}

/** Moves the first visible month to any other between `first` and `last`, which are first days of months. */
function MonthSelects({
  month,
  first,
  last,
  locale,
  labels,
  onMove
}: {
  month: string
  first: string
  last: string
  locale?: string
  labels: { month: string; year: string }
  onMove: (month: string) => void
}) {
  const monthName = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' })
  const yearName = new Intl.DateTimeFormat(locale, { year: 'numeric', timeZone: 'UTC' })
  const january = `${month.slice(0, 4)}-01-01`
  const months = Array.from({ length: 12 }, (_, index) => moveMonth(january, index)).filter((value) => value >= first && value <= last)
  const newest = Number(last.slice(0, 4))
  // The same month in each year, newest first, or the nearest one the calendar can open on.
  const years = Array.from({ length: newest - Number(first.slice(0, 4)) + 1 }, (_, index) =>
    clamp(`${newest - index}${month.slice(4)}`, first, last)
  )
  return (
    <div className={styles.monthSelects}>
      <WebSelect rootClassName={styles.monthSelect} className={styles.monthControl} aria-label={labels.month} value={month} onChange={(event) => onMove(event.target.value)}>
        {months.map((value) => <option key={value} value={value}>{monthName.format(parse(value))}</option>)}
      </WebSelect>
      <WebSelect rootClassName={styles.monthSelect} className={styles.monthControl} aria-label={labels.year} value={month} onChange={(event) => onMove(event.target.value)}>
        {years.map((value) => <option key={value} value={value}>{yearName.format(parse(value))}</option>)}
      </WebSelect>
    </div>
  )
}

function Month({
  first,
  draft,
  min,
  max,
  locale,
  focusable,
  hint,
  selects,
  onPick
}: {
  first: string
  draft: DateRange
  min?: string
  max?: string
  locale?: string
  focusable?: string
  /** The id of the calendar's keyboard description. */
  hint: string
  /** Controls shown in place of the month's name, which still names the grid. */
  selects?: ReactNode
  onPick: (date: string) => void
}) {
  const name = useId()
  const start = parse(first)
  const offset = (start.getUTCDay() + 6) % 7
  const days = (parse(moveMonth(first, 1)).getTime() - start.getTime()) / DAY
  const heading = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' })
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })
  const long = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' })
  const full = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: 'UTC' })
  const weekdays = Array.from({ length: 7 }, (_, index) => new Date(Date.UTC(2024, 0, index + 1)))
  const cells: ReactNode[] = [
    ...Array.from({ length: offset }, (_, index) => <span key={`empty-${index}`} role="gridcell" />),
    ...Array.from({ length: days }, (_, index) => {
      const current = new Date(start.getTime() + index * DAY)
      const date = iso(current)
      return (
        <span key={date} role="gridcell" className={styles.cell}>
          <DateCalendarDay date={date} name={full.format(current)}
            selected={date === draft.start || date === draft.end}
            endpoint={
              date === draft.start ? (date === draft.end ? 'both' : 'start') : date === draft.end ? 'end' : undefined
            }
            inRange={date >= draft.start && date <= draft.end}
            disabled={Boolean((min && date < min) || (max && date > max))}
            tabIndex={date === focusable ? 0 : -1}
            onPick={onPick}
          />
        </span>
      )
    })
  ]
  const weeks = Array.from({ length: Math.ceil(cells.length / 7) }, (_, week) => cells.slice(week * 7, week * 7 + 7))
  return (
    <div className={styles.month}>
      {selects}
      <p id={name} className={styles.monthName} hidden={Boolean(selects)}>{heading.format(start)}</p>
      <div role="grid" aria-labelledby={name} aria-describedby={hint} className={styles.days}>
        <div role="row" className={styles.week}>
          {weekdays.map((day, index) => (
            <span key={index} role="columnheader" aria-label={long.format(day)} className={styles.weekday}>{weekday.format(day)}</span>
          ))}
        </div>
        {weeks.map((week, index) => (
          <div key={index} role="row" className={styles.week}>{week}</div>
        ))}
      </div>
    </div>
  )
}

type SingleDayProps = {
  selection: 'day'
  value: string
  today: string
  todayLabel: string
  onSelect: (date: string) => void
  min?: string
  max?: string
  monthSelect?: never
  variant?: never
  locale?: string
  theme?: 'dark' | 'light'
  labels?: Pick<DateRangeLabels, 'previousMonth' | 'nextMonth' | 'keyboardHint'>
}

type RangeProps = PickerProps & { selection?: 'range'; compact?: boolean }

export function DateRangePicker(props: RangeProps) {
  return <CalendarPicker {...props} />
}

function CalendarPicker(props: SingleDayProps | RangeProps) {
  const { min, max, locale } = props
  const theme = props.variant === 'shop' ? 'dark' : (props.theme ?? 'dark')
  const labels = { ...defaults, ...props.labels }
  const single = props.selection === 'day'
  const compact = single || Boolean(props.compact)
  const presets = single ? [] : (props.presets ?? [])
  const value = single ? { start: props.value, end: props.value } : props.value
  const opening = (!single && props.openOn) || value.end
  const [draft, setDraft] = useState(value)
  // The preset chosen, which days picked by hand clear. Its days alone don't name it: two may cover the same ones.
  const [chosen, setChosen] = useState(single ? undefined : props.presetId)
  const covering = presets.filter(({ range }) => range.start === draft.start && range.end === draft.end)
  // A caller that names the preset in force means it: days it, or a pick by hand, leaves without one stay without one.
  const named = !single && props.presetId !== undefined
  const marked = (covering.find(({ id }) => id === chosen) ?? (!named && covering.length === 1 ? covering[0] : undefined))?.id
  const [choosingEnd, setChoosingEnd] = useState(false)
  const [month, setMonth] = useState(() => firstMonth(opening, compact, min, max))
  // Whether the phone layout's Custom was chosen; the wide layout and a picker without presets always show the calendar.
  const [custom, setCustom] = useState(false)
  const showCalendar = !compact || presets.length === 0 || custom
  const hint = useId()
  // The day that takes the calendar's Tab stop, and whether the next render moves the keyboard focus to it.
  const [active, setActive] = useState(() => clamp(opening, min, max))
  const calendar = useRef<HTMLDivElement>(null)
  const previousButton = useRef<HTMLButtonElement>(null)
  const nextButton = useRef<HTMLButtonElement>(null)
  const focusActive = useRef(false)
  const footer = useRef<HTMLDivElement>(null)
  const presetList = useRef<HTMLDivElement>(null)
  const customButton = useRef<HTMLButtonElement>(null)
  const isFirst = (visible: string) => Boolean(min && visible <= moveMonth(min, 0))
  const isLast = (visible: string) => Boolean(max && visible >= moveMonth(max, 0))
  const arrowAtLimit = (focused: Element | null, first: string) =>
    (focused === previousButton.current && isFirst(first)) ||
    (focused === nextButton.current && isLast(compact ? first : moveMonth(first, 1)))
  // A resize across the two layouts keeps the day or the control that has the focus, and the month it is in. The days
  // of the second column change place, so a focused day becomes the active one and takes the focus again.
  const [laidOutCompact, setLaidOutCompact] = useState(compact)
  if (laidOutCompact !== compact) {
    setLaidOutCompact(compact)
    const focused = document.activeElement
    const inCalendar = Boolean(calendar.current?.contains(focused))
    const day = inCalendar && focused instanceof HTMLElement ? focused.dataset.date : undefined
    if (day) {
      setActive(day)
      focusActive.current = true
    }
    if (compact && presetList.current?.contains(focused)) setCustom(false)
    let shown = month
    if (compact && (inCalendar || footer.current?.contains(focused))) {
      // The calendar stays, as if Custom were chosen: on its second month when the active day is there, unless the focus
      // is on a select, which names the first one.
      setCustom(true)
      const kept = day ?? active
      const inSecondMonth = kept > lastDay(month) && kept <= lastDay(moveMonth(month, 1))
      if (inSecondMonth && !(focused instanceof HTMLSelectElement)) shown = moveMonth(kept, 0)
    }
    // Widened while Custom has the focus: Custom goes, and the calendar's active day takes the focus.
    if (!compact && focused != null && focused === customButton.current) focusActive.current = true
    // Widened on the last month: it moves to the second column, so the calendar never opens past `max`.
    if (!compact && max && month > firstMonth(max, false, min, max)) shown = firstMonth(max, false, min, max)
    if (shown !== month) setMonth(shown)
    // An arrow with nowhere left to go is disabled, which would drop its focus out of the dropdown: the active day takes it.
    if (inCalendar && arrowAtLimit(focused, shown)) focusActive.current = true
  }
  const next = moveMonth(month, 1)
  const lastVisible = compact ? month : next
  const pageMonth = (button: HTMLButtonElement, target: string) => {
    if (button === document.activeElement && arrowAtLimit(button, target)) focusActive.current = true
    setMonth(target)
  }
  const selects = props.monthSelect && (
    <MonthSelects
      month={month}
      first={moveMonth(props.min, 0)}
      last={firstMonth(props.max, compact, props.min, props.max)}
      locale={locale}
      labels={{ month: labels.month, year: labels.year }}
      onMove={setMonth}
    />
  )
  const focusable = clamp(clamp(active, month, lastDay(lastVisible)), min, max)
  useEffect(() => {
    if (!focusActive.current) return
    focusActive.current = false
    calendar.current?.querySelector<HTMLElement>(`[data-date="${focusable}"]`)?.focus()
  })
  const cancel = () => {
    setDraft(value)
    if (!single) setChosen(props.presetId)
    setChoosingEnd(false)
    setMonth(firstMonth(opening, compact, min, max))
    setActive(clamp(opening, min, max))
    setCustom(false)
    if (!single) props.onCancel()
  }
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const from = (event.target as HTMLElement).dataset.date
    const to = from && keyTarget(from, event.key, event.shiftKey)
    if (!from || !to) return
    event.preventDefault()
    const day = clamp(to, min, max)
    // At `min` or `max` the key leads nowhere: no render follows to take a focus request.
    if (day === from) return
    if (day < month) setMonth(moveMonth(day, 0))
    else if (day > lastDay(lastVisible)) setMonth(moveMonth(day, compact ? 0 : -1))
    setActive(day)
    focusActive.current = true
  }
  const pick = (date: string) => {
    if (single) {
      props.onSelect(date)
      return
    }
    setActive(date)
    setChosen(undefined)
    if (choosingEnd) {
      setDraft(date < draft.start ? { start: date, end: draft.start } : { start: draft.start, end: date })
      setChoosingEnd(false)
    } else {
      setDraft({ start: date, end: date })
      setChoosingEnd(true)
    }
  }
  const usable = (range: DateRange) => (!min || range.start >= min) && (!max || range.end <= max)
  const choosePreset = ({ id, range }: DateRangePreset) => {
    if (single || !usable(range)) return
    if (compact) {
      props.onApply(range, id)
    } else {
      setDraft(range)
      setChosen(id)
      setChoosingEnd(false)
      setMonth(firstMonth(range.end, false, min, max))
      setActive(range.end)
    }
  }
  return (
    <div className={styles.picker} data-theme={theme} data-variant={props.variant === 'shop' ? 'shop' : undefined} data-compact={compact || undefined} data-month-select={Boolean(selects) || undefined}>
      {presets.length > 0 && (!compact || !showCalendar) && (
        <div ref={presetList} className={styles.presets}>
          {presets.filter(({ range }) => usable(range)).map((preset) => (
            <DatePresetItem key={preset.id} selected={preset.id === marked} onClick={() => choosePreset(preset)}>{preset.label}</DatePresetItem>
          ))}
          {compact && (
            <DatePresetItem
              ref={customButton}
              onClick={() => {
                // This button goes away with the presets, so the focus moves on to the calendar.
                focusActive.current = true
                setCustom(true)
              }}
            >
              {labels.custom}
            </DatePresetItem>
          )}
        </div>
      )}
      {showCalendar && (
        <>
          <div ref={calendar} className={styles.calendar} onKeyDown={moveFocus}>
            <span id={hint} hidden>{labels.keyboardHint ?? defaults.keyboardHint}</span>
            {/* Explicit tab stops keep WebKit from focusing the surrounding page and dismissing the picker before click. */}
            <button ref={previousButton} type="button" tabIndex={0} className={styles.previous} aria-label={labels.previousMonth} disabled={isFirst(month)} onClick={(event) => pageMonth(event.currentTarget, moveMonth(month, -1))}>‹</button>
            <Month first={month} draft={draft} min={min} max={max} locale={locale} focusable={focusable} hint={hint} selects={selects} onPick={pick} />
            {!compact && <Month first={next} draft={draft} min={min} max={max} locale={locale} focusable={focusable} hint={hint} onPick={pick} />}
            <button ref={nextButton} type="button" tabIndex={0} className={styles.next} aria-label={labels.nextMonth} disabled={isLast(lastVisible)} onClick={(event) => pageMonth(event.currentTarget, next)}>›</button>
          </div>
          <div ref={footer} className={styles.footer}>
            {single ? (
              <Button size="md" viewport="mobile" variant={theme === 'light' ? 'outlineOnLight' : 'outline'} disabled={clamp(props.today, min, max) !== props.today} onClick={() => props.onSelect(props.today)}>{props.todayLabel}</Button>
            ) : (
              <>
                <span aria-live="polite">{formatDateRange(draft, locale)}</span>
                <Button size={compact ? 'md' : 'sm'} viewport={compact ? 'mobile' : 'desktop'} variant={theme === 'light' ? 'outlineOnLight' : 'outline'} onClick={cancel}>{labels.cancel}</Button>
                <Button size={compact ? 'md' : 'sm'} viewport={compact ? 'mobile' : 'desktop'} variant={theme === 'light' ? 'secondary' : 'primary'} disabled={choosingEnd || !usable(draft)} onClick={() => (marked === undefined ? props.onApply(draft) : props.onApply(draft, marked))}>{labels.apply}</Button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function DateRangePickerMobile(props: PickerProps) {
  return <DateRangePicker {...props} compact />
}

/** A single-day calendar applies a choice immediately and offers Today inside the month. */
export function DateRangeDropdown(picker: (RangeProps | SingleDayProps) & { triggerLabel: string }) {
  const { triggerLabel } = picker
  const id = useId()
  const [open, setOpen] = useState(false)
  const narrow = useMediaQuery('(max-width: 767px)')
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const close = () => {
    setOpen(false)
    trigger.current?.focus()
  }
  // Inside the viewport first, so that moving the focus into the picker scrolls nothing sideways.
  useLayoutEffect(() => {
    const element = popover.current
    if (!open || !element) return
    const place = () => {
      element.style.setProperty('--date-range-shift', '0px')
      element.style.setProperty('--date-range-shift', `${viewportShift(element.getBoundingClientRect(), GUTTER)}px`)
    }
    place()
    // A width that crosses the phone breakpoint resizes the picker only after this resize event: re-place it whenever
    // its own box changes, which is after layout and before paint.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
    observer?.observe(element)
    ;(
      element.querySelector<HTMLElement>('[data-date][tabindex="0"]') ??
      element.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      element.querySelector<HTMLElement>('button:not(:disabled)')
    )?.focus()
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('resize', place)
      observer?.disconnect()
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return (
    <div ref={root} className={styles.dropdown} data-theme={picker.variant === 'shop' ? 'dark' : (picker.theme ?? 'dark')} data-variant={picker.variant === 'shop' ? 'shop' : undefined} onBlur={(event) => {
      // The focus leaving the dropdown (Tab past its last control) dismisses it as an outside press does.
      if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }} onKeyDown={(event) => {
      if (open && event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      }
    }}>
      <DateRangeTrigger iconOnMobile={picker.selection === 'day'} triggerRef={trigger} id={`${id}-trigger`} expanded={open} controls={id} onClick={() => setOpen(!open)}>{triggerLabel}</DateRangeTrigger>
      {open && (
        <div ref={popover} id={id} className={styles.popover} role="dialog" aria-labelledby={`${id}-trigger`}>
          {picker.selection === 'day' ? (
            <CalendarPicker {...picker} onSelect={(date: string) => { close(); picker.onSelect(date) }} />
          ) : (
            <DateRangePicker {...picker} compact={picker.compact ?? narrow} onCancel={() => { close(); picker.onCancel() }} onApply={(...applied) => { close(); picker.onApply(...applied) }} />
          )}
        </div>
      )}
    </div>
  )
}
