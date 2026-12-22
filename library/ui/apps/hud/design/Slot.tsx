// Slot — the shared WearableSlot drawn with the HUD's rarity tiles, as the item cards are.

import { WearableSlot, type WearableSlotLabels, type WearableSlotProps } from '@dcl/one-ui'
import { rarityTile } from './rarityArt'

export type SlotLabels = WearableSlotLabels
export type SlotProps = Omit<WearableSlotProps, 'tile'>

export function Slot(props: SlotProps): React.JSX.Element {
  return <WearableSlot {...props} tile={props.thumbnail != null ? rarityTile(props.rarity ?? 'base') : undefined} />
}
