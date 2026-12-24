import { Dropdown, type DropdownOption } from '@dcl/one-ui'
import { cx } from '@/data/lib/creators/cx'
import { portalRoot } from '../../portalRoot'
import styles from './Select.module.css'

export type SelectOption<T extends string> = DropdownOption<T>

type Props<T extends string> = {
  value: T | null
  options: SelectOption<T>[]
  onChange: (value: T) => void
  placeholder?: string
  /** `glyph` shows only the selected option's icon, for a select sitting inside another field; `compact` is a short trigger for toolbars. */
  variant?: 'default' | 'glyph' | 'compact'
  /** The select's name. It is drawn above the select with `labelShown`; without it, the caller draws its own. */
  ariaLabel: string
  labelShown?: boolean
  disabled?: boolean
  className?: string
  testId?: string
}

/** A single choice from a list, in the creators pages' look. */
export function Select<T extends string>({
  value,
  options,
  onChange,
  placeholder,
  variant = 'default',
  ariaLabel,
  labelShown = false,
  disabled = false,
  className,
  testId = 'select'
}: Props<T>) {
  return (
    <Dropdown
      className={cx(variant !== 'glyph' && styles.fill, className)}
      variant={variant === 'default' ? 'semiTransparent' : 'dark'}
      iconOnly={variant === 'glyph'}
      label={ariaLabel}
      labelHidden={!labelShown}
      value={value}
      options={options}
      onChange={onChange}
      confirmsChoice
      placeholder={placeholder}
      disabled={disabled}
      portalTarget={portalRoot}
      testId={testId}
    />
  )
}
