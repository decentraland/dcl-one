// url=<DCL_FIGMA_FILE>?node-id=15772-654
// source=components/SegmentedSwitch/SegmentedSwitch.tsx
// component=SegmentedSwitchIcon
// contract=1
// required=selected
// states=icon-first#17857:0,icon-second#17857:43,label-first#17857:86,label-second#17857:129

// Hand-written component: hover and pressed follow the browser, so of `state` only disabled is a prop.
// Icons and labels are the caller's `options`; show-icons and show-labels are one `display` prop
// The reader cannot combine two booleans, so show-labels maps to `both` and a label-only instance needs `display="label"` by hand:
// `show-icons` stays unmapped and the resolver reports it.
import figma from 'figma'
const instance = figma.selectedInstance
const display = instance.getBoolean('show-labels#17857:215', { true: ' display="both"', false: '' })
const value = instance.getEnum('selected', { first: '{options[0].value}', second: '{options[1].value}' })
const size = instance.getEnum('size', { lg: 'lg', md: 'md', sm: 'sm', xs: 'xs', xxs: 'xxs' })
const device = instance.getEnum('viewport', { desktop: 'desktop', mobile: 'mobile' })
const state = instance.getEnum('state', { default: '', hover: '', pressed: '', disabled: ' disabled' })

export default {
  example: figma.tsx`<SegmentedSwitchIcon aria-label={label} options={options} value=${value} onChange={onChange} size="${size}" device="${device}"${state}${display} />`,
  imports: ["import { SegmentedSwitchIcon } from '@dcl/one-ui'"],
  id: 'segmented-switch-icon',
  metadata: { nestable: true }
}
