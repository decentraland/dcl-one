// url=<DCL_FIGMA_FILE>?node-id=15785-43185
// source=components/CloseButton/CloseButton.tsx
// component=CloseButton
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

const variant = instance.getEnum('style', {
  filled: 'filled',
  plain: 'plain',
  subtle: 'subtle',
  'subtle-sm': 'subtle-sm',
  'filled-sm': 'filled-sm',
  'rounded-lg': 'rounded-lg',
  'rounded-md': 'rounded-md',
  'rounded-sm': 'rounded-sm',
  'rounded-xs': 'rounded-xs'
})
// Hover is the look the component draws under the pointer.
const state = instance.getEnum('state', { default: '', hover: '' })

export default {
  example: figma.tsx`<CloseButton variant="${variant}" onClick={onClose}${state} />`,
  imports: ["import { CloseButton } from '@dcl/one-ui'"],
  id: 'close-button',
  metadata: { nestable: true }
}
