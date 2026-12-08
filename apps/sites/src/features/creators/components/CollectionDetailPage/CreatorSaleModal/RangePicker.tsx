import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import DatePicker from 'react-datepicker'
import { enUS } from 'date-fns/locale'
import 'react-datepicker/dist/react-datepicker.css'
import { useMorphFrom } from '../../../hooks/useMorphFrom'
import { useIntl } from '@/data/lib/creators/intl'
import { useTranslation } from '@/data/lib/creators/intl'
import { breakpoints } from '@/data/lib/creators/theme'
import styles from './RangePicker.module.css'

// One px past `sm`, so the two-month calendar and the phone's stacked presets never both apply.
const WIDE = `(min-width: ${breakpoints.sm + 1}px)`

const EARLIEST = new Date(2020, 0, 1)

function useWide(): boolean {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(WIDE).matches)
  useEffect(() => {
    const list = window.matchMedia?.(WIDE)
    if (!list) return
    const onChange = () => setWide(list.matches)
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [])
  return !!wide
}

function openOn(date: Date, twoMonths: boolean): Date {
  if (!twoMonths) return date
  return new Date(date.getFullYear(), date.getMonth() - 1, 1)
}

export type RangePickerHandle = { close: () => void }

export function RangePicker({
  from,
  to,
  min = EARLIEST.getTime(),
  max,
  presets,
  handle,
  stretch = false,
  label: labelProp,
  triggerSelector = '[data-range-trigger]',
  testId = 'store-range',
  presetTestId = 'store-period',
  onApply,
  onClose
}: {
  from: number | undefined
  to: number | undefined
  min?: number
  stretch?: boolean
  label?: string
  triggerSelector?: string
  testId?: string
  presetTestId?: string
  presets?: { key: string; label: string; active: boolean; onPick: () => void }[]
  handle?: Ref<RangePickerHandle>
  onApply: (from: number, to: number) => void
  onClose: () => void
  max?: number
}) {
  const { t } = useTranslation()
  const { locale } = useIntl()
  const label = labelProp ?? t('creator_sale.range_period')
  const [start, setStart] = useState<Date | null>(from != null ? new Date(from) : null)
  const [end, setEnd] = useState<Date | null>(to != null ? new Date(to) : null)
  const ref = useRef<HTMLDivElement>(null)
  const wide = useWide()
  const twoMonths = wide && !stretch
  const leave = useMorphFrom(ref, triggerSelector)
  const close = useCallback(() => leave(onClose), [leave, onClose])
  useImperativeHandle(handle, () => ({ close }), [close])

  useEffect(() => {
    function onPointer(event: PointerEvent) {
      const target = event.target as Node
      if (ref.current?.contains(target)) return
      // The trigger closes the picker from its own click; closing here too would let that click reopen it.
      if ((target as Element).closest?.(triggerSelector)) return
      close()
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') close()
      if (event.key !== 'Tab' || !ref.current) return
      const focusable = [
        ...ref.current.querySelectorAll<HTMLElement>('button:not([disabled]), select:not([disabled]), [tabindex="0"]')
      ]
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [close, triggerSelector])

  useEffect(() => {
    const panel = ref.current
    const trigger = document.activeElement as HTMLElement | null
    const preset = panel?.querySelector<HTMLElement>('[data-preset][aria-pressed="true"]')
    const day = panel?.querySelector<HTMLElement>('.react-datepicker__day[tabindex="0"]')
    ;(preset ?? day ?? panel)?.focus()
    return () => {
      const active = document.activeElement
      if (active && active !== document.body && !panel?.contains(active)) return
      // Safari does not focus a button on click, so the element focused at open may not be the trigger.
      const fallback = document.querySelector<HTMLElement>(triggerSelector)
      ;(trigger?.isConnected && trigger.matches(triggerSelector) ? trigger : fallback)?.focus()
    }
  }, [triggerSelector])

  const format = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' })
  const summary = start
    ? end
      ? t('creator_sale.when_range', { from: format.format(start), to: format.format(end) })
      : t('creator_sale.range_pick_end', { from: format.format(start) })
    : t('creator_sale.range_pick_start')

  return (
    <div
      className={styles.root}
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabIndex={-1}
      data-stretch={stretch ? '' : undefined}
      data-testid={`${testId}-picker`}
    >
      <div className={styles.body}>
        {presets?.length ? (
          <div className={styles.presets} role="group" aria-label={t('creator_sale.range_presets')}>
            {presets.map(preset => (
              <button
                className={styles.preset}
                key={preset.key}
                type="button"
                aria-pressed={preset.active}
                data-preset=""
                onClick={() => leave(preset.onPick)}
                data-testid={`${presetTestId}-${preset.key}`}
              >
                {preset.label}
              </button>
            ))}
          </div>
        ) : null}
        <DatePicker
          inline
          selectsRange
          startDate={start}
          endDate={end}
          onChange={([nextStart, nextEnd]) => {
            setStart(nextStart)
            setEnd(nextEnd)
          }}
          maxDate={max != null ? new Date(max) : undefined}
          minDate={new Date(min)}
          monthsShown={twoMonths ? 2 : 1}
          openToDate={openOn(end ?? start ?? new Date(max ?? Date.now()), twoMonths)}
          calendarStartDay={1}
          locale={enUS}
        />
      </div>
      <div className={styles.foot}>
        <span data-testid={`${testId}-summary`}>{summary}</span>
        <div className={styles.actions}>
          <button className={styles.btn} type="button" onClick={close}>
            {t('creator_sale.range_cancel')}
          </button>
          <button
            className={styles.btn}
            type="button"
            data-variant="primary"
            disabled={!start || !end}
            onClick={() => start && end && leave(() => onApply(start.getTime(), end.getTime()))}
            data-testid={`${testId}-apply`}
          >
            {t('creator_sale.range_apply')}
          </button>
        </div>
      </div>
    </div>
  )
}
