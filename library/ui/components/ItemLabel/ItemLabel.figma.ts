// url=<DCL_FIGMA_FILE>?node-id=18240-616
// source=components/ItemLabel/ItemLabel.tsx
// component=ItemLabel
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

const variant = instance.getEnum('type', { smart: 'smart', amount: 'amount', new: 'new' })
const content = instance.getEnum('type', { smart: '', amount: '{amount}', new: '' })

export default {
  example: figma.tsx`<ItemLabel variant="${variant}">${content}</ItemLabel>`,
  imports: ["import { ItemLabel } from '@dcl/one-ui'"],
  id: 'item-label',
  metadata: { nestable: true }
}
