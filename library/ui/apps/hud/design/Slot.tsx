// Slot — the Backpack's category slot, ported from the Slot set of Figma's Explorer library (not in the DCL-ONE
// Design System, so it has no mapping): the category's glyph and a 70px preview of the equipped item on its rarity,
// orange while it filters the catalogue. The slot is one button with `aria-pressed`; its unequip button and hide
// toggle are buttons beside it, never inside it. The Backpack is its only host.
import { useState, type CSSProperties, type ReactNode } from 'react'
import type { WearableCardRarity } from '@dcl/one-ui'
// the shared WearableCard's rarity tones (--item-rarity), so a slot's preview matches the item cards
import rarityStyles from '../../../components/WearableCard/rarity.module.css'
import styles from './Slot.module.css'

export type SlotLabels = {
  /** The unequip button's accessible name. */
  unequip: string
  /** The hide toggle's accessible name while the item is hidden. */
  show: string
  /** The hide toggle's accessible name while a hidden item is shown anyway. */
  hide: string
}

export type SlotProps = {
  /** The category's name: the slot's accessible name. */
  label: string
  /** The category's glyph, drawn at 40px before the preview. */
  icon: ReactNode
  /** The equipped item's picture. Without one the slot is empty. */
  thumbnail?: string
  /** The equipped item's rarity, which tints the preview behind its picture. */
  rarity?: WearableCardRarity
  /** The preview's background, a URL (the host's rarity tile). Without it, a wash of the rarity's colour. */
  tile?: string
  /** The slot filters the catalogue: its orange fill, reported as `aria-pressed`. */
  selected?: boolean
  /** The slot's item is still loading: a shimmering preview, and the slot cannot be pressed. */
  loading?: boolean
  /** The category cannot be used: a lock in the preview, and the slot cannot be pressed. */
  blocked?: boolean
  /** The equipped item is hidden by another one: the hide toggle shows. */
  hidden?: boolean
  /** A hidden item the player shows anyway: the toggle reads pressed and draws `shownIcon`. */
  forced?: boolean
  /** The item was just hidden: a red pulse around the preview. */
  hiding?: boolean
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
  /** The lock drawn in a blocked slot. */
  lockIcon?: ReactNode
  /** A sound name the host's UI sound root plays on the unequip button. */
  unequipSound?: string
  labels?: Partial<SlotLabels>
  className?: string
}

const cross = (
  <svg width={10} height={10} viewBox="0 0 10 10" fill="none" focusable="false" aria-hidden="true">
    <path d="M1 1l8 8M9 1L1 9" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" />
  </svg>
)

/**
 * A category slot of the Explorer's Backpack (Figma Explorer library `Slot`): the category's glyph and the
 * equipped item's preview, orange while it filters the catalogue. The slot itself is one button; its unequip button
 * and its hide toggle are buttons beside it, never inside it, so each is reachable on its own.
 */
export function Slot({
  label,
  icon,
  thumbnail,
  rarity = 'base',
  tile,
  selected = false,
  loading = false,
  blocked = false,
  hidden = false,
  forced = false,
  hiding = false,
  onSelect,
  onUnequip,
  onToggleHidden,
  hiddenIcon,
  shownIcon,
  unequipIcon,
  lockIcon,
  unequipSound,
  labels,
  className
}: SlotProps) {
  const [failed, setFailed] = useState<string | null>(null)
  const filled = thumbnail != null && !loading && !blocked
  const text = {
    unequip: labels?.unequip ?? `Unequip ${label}`,
    show: labels?.show ?? `Show ${label}`,
    hide: labels?.hide ?? `Hide ${label}`
  }
  const state = loading ? 'loading' : blocked ? 'blocked' : filled ? 'filled' : 'empty'
  return (
    <div
      className={[styles.root, selected && styles.selected, className].filter(Boolean).join(' ')}
      data-state={state}
      data-hiding={hiding || undefined}
    >
      <button
        type="button"
        className={styles.main}
        aria-label={label}
        aria-pressed={selected}
        aria-busy={loading || undefined}
        disabled={loading || blocked}
        onClick={onSelect}
      >
        <span className={styles.fill} aria-hidden="true" />
        <span className={styles.icon} aria-hidden="true">
          {icon}
        </span>
        <span
          className={[styles.preview, filled && rarityStyles.tone].filter(Boolean).join(' ')}
          data-rarity={filled ? rarity : undefined}
          style={filled && tile != null ? ({ '--slot-tile': `url("${tile}")` } as CSSProperties) : undefined}
          aria-hidden="true"
        >
          {filled && thumbnail !== '' && failed !== thumbnail && (
            <img className={styles.picture} src={thumbnail} alt="" onError={() => setFailed(thumbnail)} />
          )}
          {blocked && lockIcon != null && <span className={styles.lock}>{lockIcon}</span>}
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
