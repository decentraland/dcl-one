// url=<DCL_FIGMA_FILE>?node-id=19206-428
// source=components/MarkAsFavorite/MarkAsFavorite.tsx
// component=MarkAsFavorite
// contract=1
// states=count#19206:0
import figma from 'figma'

const instance = figma.selectedInstance
const theme = instance.getEnum('theme', { light: 'light', dark: 'dark' })
const size = instance.getEnum('size', { md: 'md', sm: 'sm' })
// Hover is the pointer's state, not a prop. The count is data: the caller passes a number, so Figma's text is not copied.
const selected = instance.getEnum('state', { default: '{false}', hover: '{false}', selected: '' })

export default {
  example: figma.tsx`<MarkAsFavorite count={count} size="${size}" theme="${theme}" selected${selected} aria-label={label} onClick={onToggle} />`,
  imports: ["import { MarkAsFavorite } from '@dcl/one-ui'"],
  id: 'favorite-counter',
  metadata: { nestable: true }
}
