// url=<DCL_FIGMA_FILE>?node-id=15724-581
// source=components/CreditsButton/CreditsButton.tsx
// component=CreditsButton
// contract=1
// states=hover,pressed,disabled,loading
import figma from 'figma'
const instance = figma.selectedInstance

const state = instance.getEnum('state', {
  default: '',
  hover: '',
  pressed: '',
  disabled: ' disabled',
  loading: ' loading'
})
const labelLayer = instance.findText('label')
const label = labelLayer.type === 'TEXT' ? labelLayer.textContent : ''

export default {
  example: figma.tsx`<CreditsButton${state} label="${label}" onClick={onBuyCredits} />`,
  imports: ["import { CreditsButton } from '@dcl/one-ui'"],
  id: 'button-credits',
  metadata: { nestable: true }
}
