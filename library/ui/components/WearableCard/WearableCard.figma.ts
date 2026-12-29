// url=<DCL_FIGMA_FILE>?node-id=10649-3118
// source=components/WearableCard/WearableCard.tsx
// component=WearableCard
// contract=1
// states=state
import figma from 'figma'
const instance = figma.selectedInstance

// The Explorer Backpack's item tile. Hover and its EQUIP or UNEQUIP action are the card's own pointer states;
// `multiple-items` is the `count` of copies. The `loading` tile is not a WearableCard: the grid draws a Skeleton
// there. `size={120}` draws the design's 120px tile and `selectedRing` its selected ring; without them the card keeps
// the HUD's older 126px tile and marks a selected card only as pressed.
const state = instance.getEnum('state', {
  idle: '',
  equipped: ' equipped',
  selected: ' selected',
  hover: '',
  'hover-equipped': ' equipped',
  incompatible: ' incompatible',
  'incompatible-selected': ' incompatible selected',
  'incompatible-hover': ' incompatible',
  'multiple-items': ' count={count}'
})

export default {
  example: figma.tsx`<WearableCard name={name} thumbnail={thumbnail} rarity={rarity} categoryIcon={categoryIcon} size={120} selectedRing${state} onClick={onClick} onEquip={onEquip} />`,
  imports: ["import { WearableCard } from '@dcl/one-ui'"],
  id: 'backpack-item'
}
