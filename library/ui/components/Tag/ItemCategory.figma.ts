// url=<DCL_FIGMA_FILE>?node-id=17122-328
// source=components/Tag/Tag.tsx
// component=Tag
// contract=1
// states=viewport,icon-swap#17122:5
import figma from 'figma'
const instance = figma.selectedInstance

// Figma's item-category-tag is the `item` variant. The glyph (icon-swap) is the caller's decorative icon.
const viewport = instance.getEnum('viewport', { desktop: '', mobile: ' viewport="mobile"' })
const label = instance.getString('label#17122:0')

export default {
  example: figma.tsx`<Tag variant="item" icon={icon}${viewport}>${label}</Tag>`,
  imports: ["import { Tag } from '@dcl/one-ui'"],
  id: 'item-category-tag'
}
