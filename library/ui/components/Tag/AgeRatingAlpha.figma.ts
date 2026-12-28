// url=<DCL_FIGMA_FILE>?node-id=8706-8009
// source=components/Tag/Tag.tsx
// component=Tag
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

// Tag draws the rating's letter only and has one size: the word (`label`) and the mobile size (`viewport`) have no
// prop, so the resolver reports both as unmapped.
const variant = instance.getEnum('rating', {
  teen: 'teen',
  adult: 'adult',
  restricted: 'restricted'
})

export default {
  example: figma.tsx`<Tag variant="${variant}" />`,
  imports: ["import { Tag } from '@dcl/one-ui'"],
  id: 'AgeRatingAlpha',
  metadata: { nestable: true }
}
