// Select — the shared Dropdown in its HUD look: a dark field and a popup list, used by the debug panel and
// anywhere a choice is needed on a dark panel.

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
  'aria-label'?: string
  /** Ids of elements that describe the control. */
  'aria-describedby'?: string
  /** Shown in the field while no option has the value (a picker that adds rather than selects). */
  placeholder?: string
}

export function Select({
  value,
  options,
  onChange,
  disabled = false,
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
      label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      placeholder={placeholder}
    />
  )
}
