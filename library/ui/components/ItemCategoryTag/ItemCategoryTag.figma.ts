// url=<DCL_FIGMA_FILE>?node-id=17122-328
// source=components/ItemCategoryTag/ItemCategoryTag.tsx
// component=ItemCategoryTag
// contract=1
// states=viewport
import figma from 'figma'
const instance = figma.selectedInstance

// The desktop tag only: the mobile viewport has no contract yet. The label and the glyph are the caller's category.
const viewport = instance.getEnum('viewport', { desktop: '' })

export default {
  example: figma.tsx`<ItemCategoryTag label={label} icon={icon}${viewport} />`,
  imports: ["import { ItemCategoryTag } from '@dcl/one-ui'"],
  id: 'item-category-tag'
}
