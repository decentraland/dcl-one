// url=<DCL_FIGMA_FILE>?node-id=15724-536
// source=components/JumpInCTA/JumpInCTA.tsx
// component=JumpInCTA
// contract=1

// Hand-written component: it always shows its label, so `type` stays unmapped and the resolver reports it. Of the
// mobile heights only lg has one here: on md and sm `responsive` draws the desktop height.
import figma from 'figma'
const instance = figma.selectedInstance

const size = instance.getEnum('size', { xl: 'xl', lg: 'lg', md: 'md', sm: 'sm' })
const state = instance.getEnum('state', {
  default: '',
  hover: '',
  disabled: ' disabled',
  loading: ' loading'
})
const viewport = instance.getEnum('viewport', { desktop: '', mobile: ' viewport="responsive"' })
const labelLayer = instance.findText('label')
const label = labelLayer.type === 'TEXT' ? labelLayer.textContent : ''

export default {
  example: figma.tsx`<JumpInCTA size="${size}"${viewport}${state} label="${label}" href={href} />`,
  imports: ["import { JumpInCTA } from '@dcl/one-ui'"],
  id: 'jump-in-cta',
  metadata: { nestable: true }
}
