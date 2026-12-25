import { Dropdown, type DropdownOption } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { portalRoot } from '../../portalRoot'
import styles from '../Select/Select.module.css'

export type MultiSelectOption<T extends string> = { value: T; label: string }

type Props<T extends string> = {
  values: T[]
  options: MultiSelectOption<T>[]
  onChange: (values: T[]) => void
  placeholder?: string
  /** Trigger text once something is picked, instead of the comma list of labels. */
  summary?: string
  disabled?: boolean
  /** `compact` is the short toolbar trigger, as in `Select`. */
  variant?: 'default' | 'compact'
  ariaLabel: string
  testId?: string
}

/** Several choices from a list: the trigger names the picked ones, and the list stays open while picking. */
export function MultiSelect<T extends string>({
  values,
  options,
  onChange,
  placeholder,
  summary,
  disabled = false,
  variant = 'default',
  ariaLabel,
  testId = 'multi-select'
}: Props<T>) {
  const { t } = useTranslation()

  // The short compact trigger counts the picks beyond the first instead of truncating a comma list.
  function valueText(chosen: readonly DropdownOption<T>[]) {
    if (chosen.length === 0) return ''
    if (summary) return summary
    return variant === 'compact' && chosen.length > 1
      ? t('multi_select.summary', { first: chosen[0].label, count: chosen.length - 1 })
      : chosen.map(option => option.label).join(', ')
  }

  return (
    <Dropdown
      multiple
      className={styles.fill}
      variant={variant === 'compact' ? 'dark' : 'semiTransparent'}
      label={ariaLabel}
      labelHidden
      value={values}
      options={options}
      // The shared list answers in option order; the item editor compares and saves the order things were picked in.
      onChange={next =>
        onChange([...values.filter(value => next.includes(value)), ...next.filter(value => !values.includes(value))])
      }
      valueText={valueText}
      placeholder={placeholder}
      disabled={disabled}
      portalTarget={portalRoot}
      testId={testId}
    />
  )
}
