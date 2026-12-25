import { OutfitSlot } from '@dcl/one-ui'
import type { Outfit } from '@explorer-core/engine/protocol'
import addGradient from '../../assets/backpack/add-gradient.webp'
import silhouette1 from '../../assets/backpack/silhouette-1.webp'
import silhouette2 from '../../assets/backpack/silhouette-2.webp'
import silhouette3 from '../../assets/backpack/silhouette-3.webp'
import silhouette4 from '../../assets/backpack/silhouette-4.webp'
import silhouette5 from '../../assets/backpack/silhouette-5.webp'

const SILHOUETTES = [silhouette1, silhouette2, silhouette3, silhouette4, silhouette5]

// One Outfits slot, the shared OutfitSlot with the HUD's silhouettes and add mark: an empty slot (silhouette; the first slot invites saving while no
// outfit is saved, and any empty slot does on hover), or a saved
// outfit with a delete button and an EQUIP button shown on hover or keyboard focus, inside the
// slot. A click shows the outfit on the avatar without equipping it. A slot is a skeleton until
// the saved outfits arrive and a spinner while its outfit is saved or deleted; while the avatar
// loads an outfit, shown or equipped, the spinner is in that slot's EQUIP button and no slot
// answers.
export function OutfitSlotCard({
  index,
  outfit,
  thumbnail,
  firstEmpty,
  equipped,
  loading,
  busy,
  equipping,
  inert,
  onSave,
  onPreview,
  onEquip,
  onDelete
}: {
  index: number
  outfit: Outfit | null
  thumbnail?: string
  firstEmpty: boolean
  equipped: boolean
  loading: boolean
  busy: 'save' | 'delete' | null
  /** The avatar is loading this slot's outfit, shown or equipped. */
  equipping: boolean
  /** Another slot's outfit is being saved, deleted or put on: this one answers nothing. */
  inert: boolean
  onSave: () => void
  onPreview: () => void
  onEquip: () => void
  onDelete: () => void
}): React.JSX.Element {
  const slot = index + 1
  return (
    <OutfitSlot
      state={loading ? 'loading' : busy != null ? 'busy' : outfit ? 'outfit' : 'empty'}
      labels={{
        save: `Save outfit in slot ${slot}`,
        preview: `Outfit ${slot}`,
        delete: `Delete Outfit ${slot}`,
        busy: `${busy === 'save' ? 'Saving' : 'Deleting'} outfit ${slot}`
      }}
      picture={thumbnail}
      silhouette={outfit ? silhouette1 : SILHOUETTES[index % 5]}
      invite={firstEmpty}
      equipped={equipped}
      equipping={equipping}
      inert={inert}
      addIcon={<img src={addGradient} alt="" width={60} height={60} />}
      equipSound="equip"
      onSave={onSave}
      onPreview={onPreview}
      onEquip={onEquip}
      onDelete={onDelete}
    />
  )
}
