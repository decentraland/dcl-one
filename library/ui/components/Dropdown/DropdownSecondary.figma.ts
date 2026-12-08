// url=<DCL_FIGMA_FILE>?node-id=16864-1552
// source=components/Dropdown/Dropdown.tsx
// component=Dropdown
// contract=1
// states=State
import figma from 'figma'
const instance = figma.selectedInstance

// Dropdown's `secondary` variant: the label sits inside the trigger before the chosen value. The mobile size has
// no Dropdown contract yet.
const state = instance.getEnum('State', { Default: '', Hover: '', Open: '', Disabled: ' disabled' })
const viewport = instance.getEnum('Viewport', { Desktop: '' })
const labelHidden = instance.getBoolean('Show label#16864:10', { true: '', false: ' labelHidden' })
const label = instance.getString('Label#16864:0')

export default {
  example: figma.tsx`<Dropdown variant="secondary" label="${label}" options={options} value={value} onChange={onChange}${labelHidden}${state}${viewport} />`,
  imports: ["import { Dropdown } from '@dcl/one-ui'"],
  id: 'dropdown-secondary'
}
