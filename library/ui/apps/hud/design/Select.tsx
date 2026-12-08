
import { Dropdown } from '@dcl/one-ui'

export interface SelectOption {
  value: string
  label: string
}

interface SelectProps {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  variant?: 'dark' | 'light'
  'aria-label'?: string
  'aria-describedby'?: string
  placeholder?: string
}

export function Select({
  value,
  options,
  onChange,
  disabled = false,
  variant = 'dark',
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  placeholder
}: SelectProps): React.JSX.Element {
  return (
    <Dropdown
      appearance="hud"
      value={value}
      options={options}
      onChange={onChange}
      disabled={disabled}
      variant={variant}
      label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      placeholder={placeholder}
    />
  )
}
