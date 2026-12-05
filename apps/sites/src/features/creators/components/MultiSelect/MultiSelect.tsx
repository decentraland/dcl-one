import { Dropdown } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'

export type MultiSelectOption<T extends string> = { value: T; label: string }

type Props<T extends string> = {
  values: T[]
  options: MultiSelectOption<T>[]
  onChange: (values: T[]) => void
  placeholder?: string
  /** Trigger text once something is picked, instead of the comma list of labels. */
  summary?: string
  disabled?: boolean
  tone?: 'default' | 'dark'
  /** `compact` is the short uppercase toolbar trigger, as in `Select`. */
  variant?: 'default' | 'compact'
  ariaLabel?: string
  testId?: string
}


export function MultiSelect<T extends string>({
  values,
  options,
  onChange,
  summary,
  variant = 'default',
  testId = 'multi-select',
  ...props
}: Props<T>) {
  const { t } = useTranslation()
  const selected = options.filter(option => values.includes(option.value))
  const valueText = summary || (variant === 'compact' && selected.length > 1
    ? t('multi_select.summary', { first: selected[0].label, count: selected.length - 1 })
    : undefined)

  return (
    <Dropdown
      {...props}
      appearance="creators"
      multiple
      value={values}
      options={options}
      onChange={onChange}
      variant={variant}
      valueText={valueText}
      testId={testId}
    />
  )
}
