// OutfitSlot — Figma's OutfitSlot (the Explorer Backpack's saved outfit card), in its states: Empty, SaveIdle and
// SaveHover (an empty slot inviting a save), Saving, Outfit and HoverOutfit, plus a loading skeleton. A saved outfit
// shows its picture; hovered or holding the keyboard's focus it glows and offers its delete and EQUIP buttons.
import { useState, type CSSProperties, type ReactNode } from 'react'
import { Button } from '../Button/Button'
import { Skeleton } from '../Skeleton/Skeleton'
import { Spinner } from '../Spinner/Spinner'
import { GeneralAdd, GeneralDelete } from '../../foundations/icons/general'
import styles from './OutfitSlot.module.css'

export type OutfitSlotLabels = {
  /** The empty slot's name, its button saving the current outfit there. */
  save: string
  /** The saved outfit's name, its button showing the outfit. */
  preview: string
  /** The delete button's name. */
  delete: string
  /** The EQUIP button's name, also its text. `EQUIP` by default. */
  equip?: string
  /** The busy slot's name while its outfit is saved or deleted. */
  busy?: string
  /** The empty slot's text. `Empty`, `Slot` on two lines by default. */
  empty?: ReactNode
  /** The invitation's text. `SAVE OUTFIT` by default. */
  saveText?: string
}

export type OutfitSlotProps = {
  /**
   * `loading` until the saved outfits arrive, `busy` while this slot's outfit is saved or deleted, `empty` or
   * `outfit` otherwise.
   */
  state: 'loading' | 'busy' | 'empty' | 'outfit'
  labels: OutfitSlotLabels
  /** The saved outfit's picture, a URL, or the host's own element. The silhouette without one. */
  picture?: string | ReactNode
  /** The host's picture of an avatar's outline, a URL drawn as a mask: the empty slot's, and a pictureless outfit's. */
  silhouette?: string
  /** An empty slot that invites a save without a hover, as the first one does while no outfit is saved. */
  invite?: boolean
  /** The outfit the avatar wears: ringed. */
  equipped?: boolean
  /** The avatar is loading this outfit: the EQUIP button spins and nothing in the slot answers. */
  equipping?: boolean
  /** Another slot is busy: nothing in this one answers. */
  inert?: boolean
  /** The invitation's mark, 60px. A plus by default. */
  addIcon?: ReactNode
  /** A sound name the host's UI sound root plays on EQUIP. */
  equipSound?: string
  onSave?: () => void
  onPreview?: () => void
  onEquip?: () => void
  onDelete?: () => void
  className?: string
}

/**
 * A saved outfit slot of the Explorer's Backpack (Figma's OutfitSlot): empty, inviting a save, busy, loading or
 * holding an outfit. A saved outfit's card is one button that shows it; its delete and EQUIP buttons sit beside that
 * button, shown while the slot is hovered or holds the keyboard's focus, and keep taking presses while unseen.
 */
export function OutfitSlot({
  state,
  labels,
  picture,
  silhouette,
  invite = false,
  equipped = false,
  equipping = false,
  inert = false,
  addIcon,
  equipSound,
  onSave,
  onPreview,
  onEquip,
  onDelete,
  className
}: OutfitSlotProps) {
  const [failed, setFailed] = useState<string | null>(null)
  const classes = (...names: (string | false | undefined)[]): string => [styles.root, ...names, className].filter(Boolean).join(' ')
  const outline =
    silhouette != null
      ? ({ maskImage: `url("${silhouette}")`, WebkitMaskImage: `url("${silhouette}")` } as CSSProperties)
      : undefined
  if (state === 'loading') {
    return (
      <div className={classes(styles.locked)} data-state="loading">
        <Skeleton tone="sweep" className={styles.skeleton} />
      </div>
    )
  }
  if (state === 'busy') {
    return (
      <div className={classes(styles.plate)} data-state="busy" role="group" aria-label={labels.busy} aria-busy="true">
        <Spinner variant="thin" size={34} className={styles.spinner} />
      </div>
    )
  }
  if (state === 'empty') {
    return (
      <button
        type="button"
        className={classes(styles.empty, invite && !inert && styles.invite, inert && styles.locked)}
        data-state="empty"
        disabled={inert}
        aria-label={labels.save}
        onClick={onSave}
      >
        <svg className={styles.dashes} aria-hidden="true">
          <rect x="1" y="1" width="235" height="358" rx="15" />
        </svg>
        {outline != null && <span className={styles.silhouette} style={outline} aria-hidden="true" />}
        <span className={styles.emptyText}>
          {labels.empty ?? (
            <>
              Empty
              <br />
              Slot
            </>
          )}
        </span>
        <span className={styles.save}>
          <span className={styles.addIcon}>{addIcon ?? <GeneralAdd size={60} aria-hidden="true" />}</span>
          {labels.saveText ?? 'SAVE OUTFIT'}
        </span>
      </button>
    )
  }
  const locked = equipping || inert
  return (
    <div
      className={classes(styles.outfit, equipped && styles.equipped, inert && styles.locked)}
      data-state="outfit"
      data-equipping={equipping || undefined}
    >
      <span className={styles.glow} aria-hidden="true" />
      <span className={styles.card} aria-hidden="true">
        <span className={styles.pink} />
        {typeof picture === 'string' && picture !== '' && failed !== picture ? (
          <img className={styles.picture} src={picture} alt="" onError={() => setFailed(picture)} />
        ) : picture != null && typeof picture !== 'string' ? (
          <span className={styles.picture}>{picture}</span>
        ) : (
          outline != null && <span className={styles.silhouette} style={outline} />
        )}
      </span>
      {/* the card's own button starts under the delete button's strip: the two never share an area */}
      <button type="button" className={styles.preview} disabled={locked} aria-label={labels.preview} onClick={onPreview} />
      <span className={styles.ring} aria-hidden="true" />
      <Button
        iconOnly
        square="sm"
        variant="translucent"
        className={styles.delete}
        disabled={locked}
        aria-label={labels.delete}
        onClick={onDelete}
      >
        <GeneralDelete size={22} aria-hidden="true" />
      </Button>
      <Button
        variant="primary"
        size="lg"
        className={styles.equip}
        disabled={locked}
        loading={equipping}
        aria-label={labels.equip ?? 'EQUIP'}
        data-ui-sound={equipSound}
        onClick={onEquip}
      >
        {labels.equip ?? 'EQUIP'}
      </Button>
    </div>
  )
}
