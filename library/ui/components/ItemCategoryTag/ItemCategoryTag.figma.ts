// url=<DCL_FIGMA_FILE>?node-id=17122-328
// source=components/ItemCategoryTag/ItemCategoryTag.tsx
// component=ItemCategoryTag
// contract=1
// states=viewport,icon-swap#17122:5
import figma from 'figma'
const instance = figma.selectedInstance

// The desktop tag only: the mobile viewport has no contract yet. The glyph (icon-swap) is the caller's category glyph.
const viewport = instance.getEnum('viewport', { desktop: '' })
const label = instance.getString('label#17122:0')

export default {
  example: figma.tsx`<ItemCategoryTag label="${label}" icon={icon}${viewport} />`,
  imports: ["import { ItemCategoryTag } from '@dcl/one-ui'"],
  id: 'item-category-tag'
}
