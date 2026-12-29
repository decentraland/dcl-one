import { Switch as SharedSwitch } from '@dcl/one-ui'

type Props = {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  /** The accessible name; the visible text sits beside the switch, in the caller. */
  label: string
  testId: string
}

export function Switch({ checked, onChange, disabled, label, testId }: Props) {
  return (
    <SharedSwitch
      label={label}
      labelHidden
      // Replaces the name a caller's own <label> around the switch would add to.
      aria-label={label}
      checked={checked}
      disabled={disabled}
      data-testid={testId}
      onCheckedChange={onChange}
      onKeyDown={event => {
        if (event.key !== 'Enter') return
        // Enter on a native checkbox submits its form, such as a sale whose terms are still being set.
        event.preventDefault()
        event.currentTarget.click()
      }}
    />
  )
}
