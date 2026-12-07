import { Switch as SharedSwitch } from '@dcl/one-ui'

type Props = {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  label: string
  testId: string
}

export function Switch({ checked, onChange, disabled, label, testId }: Props) {
  return (
    <SharedSwitch
      appearance="creators"
      checked={checked}
      disabled={disabled}
      label={label}
      labelHidden
      data-testid={testId}
      onCheckedChange={onChange}
    />
  )
}
