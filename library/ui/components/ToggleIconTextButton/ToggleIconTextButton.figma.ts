// url=<DCL_FIGMA_FILE>?node-id=5324-1731
// source=components/ToggleIconTextButton/ToggleIconTextButton.tsx
// component=ToggleIconTextButton
// contract=1
// states=state,viewport
import figma from 'figma'

const instance = figma.selectedInstance
// The label and icon properties are design copy; the caller provides localized text and its own glyph.
const product = instance.getEnum('product', { web: '', explorer: ' product="explorer"' })
const size = instance.getEnum('size', {
  xl: ' size="xl"',
  lg: ' size="lg"',
  md: '',
  sm: ' size="sm"'
})
const selected = instance.getEnum('selected', { false: '{false}', true: '{true}' })
const viewport = instance.getEnum('viewport', { desktop: '', mobile: ' viewport="mobile"' })
const state = instance.getEnum('state', {
  default: '',
  hover: '',
  pressed: '',
  disabled: ' disabled'
})

export default {
  example: figma.tsx`<ToggleIconTextButton label={label} icon={icon} selected=${selected}${product}${size}${viewport}${state} onClick={onToggle} />`,
  imports: ["import { ToggleIconTextButton } from '@dcl/one-ui'"],
  id: 'toggle-icon-text-button',
  metadata: { nestable: true }
}
