
import { Dropdown as SharedDropdown } from '@dcl/one-ui'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'

export interface DropdownProps {
  options: string[]
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
}

export function Dropdown({ options, value, defaultValue, onChange }: DropdownProps): React.JSX.Element {
  return (
    <SharedDropdown
      appearance="hud"
      kind="sort"
      options={options}
      value={value}
      defaultValue={defaultValue}
      onChange={onChange}
      whileOpen={registerCancelLayer}
    />
  )
}
