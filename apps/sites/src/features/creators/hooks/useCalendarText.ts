import { useTranslation } from '@/data/lib/creators/intl'

/** The month title and screen reader labels of `react-datepicker`, whose own are English whatever its locale. */
export function useCalendarText() {
  const { t } = useTranslation()
  return {
    dateFormatCalendar: t('calendar.month_format'),
    previousMonthAriaLabel: t('calendar.previous_month'),
    nextMonthAriaLabel: t('calendar.next_month'),
    monthAriaLabelPrefix: t('calendar.month'),
    chooseDayAriaLabelPrefix: t('calendar.choose_day'),
    disabledDayAriaLabelPrefix: t('calendar.unavailable_day')
  }
}
