// WearableSlot — Figma's wearable-slot (the Explorer Backpack's category slot): the category's glyph and a 70px
// preview of the equipped item on its rarity, orange while it filters the catalogue. The slot is one button with
// `aria-pressed`; its unequip button and hide toggle are buttons beside it, never inside it.
import { useState, type CSSProperties, type ReactNode } from 'react'
import type { WearableCardRarity } from '../WearableCard/WearableCard'
import rarityStyles from '../WearableCard/rarity.module.css'
import styles from './WearableSlot.module.css'

export type WearableSlotLabels = {
  /** The unequip button's accessible name. */
  unequip: string
  /** The hide toggle's accessible name while the item is hidden. */
  show: string
  /** The hide toggle's accessible name while a hidden item is shown anyway. */
  hide: string
}

export type WearableSlotProps = {
  /** The category's name: the slot's accessible name. */
  label: string
  /** The category's glyph, drawn at 40px before the preview. */
  icon: ReactNode
  /** The equipped item's picture. Without one the slot is empty. */
  thumbnail?: string
  /** The equipped item's rarity: its colour behind the picture, or the host's `tile` for it. */
  rarity?: WearableCardRarity
  /** The host's picture of the rarity's tile, a URL, as WearableCard's `art.tile`. A wash of the rarity's colour without one. */
  tile?: string
  /** The slot filters the catalogue: its orange fill, reported as `aria-pressed`. */
  selected?: boolean
  /** The equipped item is hidden by another one: the hide toggle shows. */
  hidden?: boolean
  /** A hidden item the player shows anyway: the toggle reads pressed and draws `shownIcon`. */
  forced?: boolean
  /** A press on the slot. */
  onSelect?: () => void
  /** Present for a removable equipped item: the unequip button shown while the slot is hovered or focused. */
  onUnequip?: () => void
  /** Present with `hidden`: the toggle that shows a hidden item anyway, or hides it again. */
  onToggleHidden?: () => void
  /** The toggle's glyph while the item is hidden, 20px. */
  hiddenIcon?: ReactNode
  /** The toggle's glyph while a hidden item is shown anyway, 20px. */
  shownIcon?: ReactNode
  /** The unequip button's glyph, 10px. A cross by default. */
  unequipIcon?: ReactNode
  /** A sound name the host's UI sound root plays on the unequip button. */
  unequipSound?: string
  labels?: Partial<WearableSlotLabels>
  className?: string
}

const cross = (
  <svg width={10} height={10} viewBox="0 0 10 10" fill="none" focusable="false" aria-hidden="true">
    <path d="M1 1l8 8M9 1L1 9" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" />
  </svg>
)

/**
 * A category slot of the Explorer's Backpack (Figma's wearable-slot): the category's glyph and the equipped item's
 * preview, orange while it filters the catalogue. The slot itself is one button; its unequip button and its hide
 * toggle are buttons beside it, never inside it, so each is reachable on its own.
 */
export function WearableSlot({
  label,
  icon,
  thumbnail,
  rarity = 'base',
  tile,
  selected = false,
  hidden = false,
  forced = false,
  onSelect,
  onUnequip,
  onToggleHidden,
  hiddenIcon,
  shownIcon,
  unequipIcon,
  unequipSound,
  labels,
  className
}: WearableSlotProps) {
  const [failed, setFailed] = useState<string | null>(null)
  const filled = thumbnail != null
  const text = {
    unequip: labels?.unequip ?? `Unequip ${label}`,
    show: labels?.show ?? `Show ${label}`,
    hide: labels?.hide ?? `Hide ${label}`
  }
  return (
    <div
      className={[styles.root, selected && styles.selected, className].filter(Boolean).join(' ')}
      data-state={filled ? 'filled' : 'empty'}
    >
      <button
        type="button"
        className={styles.main}
        aria-label={label}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <span className={styles.fill} aria-hidden="true" />
        <span className={styles.icon} aria-hidden="true">
          {icon}
        </span>
        <span
          className={[styles.preview, rarityStyles.tone, filled && tile == null && styles.plainTile].filter(Boolean).join(' ')}
          data-rarity={filled ? rarity : undefined}
          style={filled && tile != null ? ({ '--slot-tile': `url("${tile}")` } as CSSProperties) : undefined}
          aria-hidden="true"
        >
          {filled && thumbnail !== '' && failed !== thumbnail && (
            <img className={styles.picture} src={thumbnail} alt="" onError={() => setFailed(thumbnail)} />
          )}
          <span className={styles.outline} />
        </span>
      </button>
      {hidden && onToggleHidden != null && (
        <button
          type="button"
          className={styles.toggle}
          aria-label={forced ? text.hide : text.show}
          aria-pressed={forced}
          data-forced={forced || undefined}
          onClick={onToggleHidden}
        >
          {forced ? shownIcon : hiddenIcon}
        </button>
      )}
      {onUnequip != null && filled && (
        <button
          type="button"
          className={styles.unequip}
          aria-label={text.unequip}
          data-ui-sound={unequipSound}
          onClick={onUnequip}
        >
          {unequipIcon ?? cross}
        </button>
      )}
    </div>
  )
}
