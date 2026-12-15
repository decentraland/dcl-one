// EmoteSlot — Figma's emote-slot (the Explorer Backpack's emote slot row): the slot's number on its deck, the emote's
// name and a 70px picture of it on its rarity, orange while it is the slot the next equip fills. The row is one button
// with `aria-pressed`, named by its number and its emote; its unequip button is a button beside it, never inside it.
import { useState, type CSSProperties, type ReactNode } from 'react'
import type { WearableCardRarity } from '../WearableCard/WearableCard'
import rarityStyles from '../WearableCard/rarity.module.css'
import styles from './EmoteSlot.module.css'

export type EmoteSlotProps = {
  /** The slot's number, 0 to 9: drawn on its deck and read first in the row's name. */
  number: number
  /** The equipped emote's name. Without one the slot is empty and reads `emptyLabel`. */
  name?: string
  /** The equipped emote's picture, a URL, or the host's own image element. */
  thumbnail?: string | ReactNode
  /** The equipped emote's rarity: its colour behind the picture, or the host's `tile` for it. */
  rarity?: WearableCardRarity
  /** The host's picture of the rarity's tile, a URL. A wash of the rarity's colour without one. */
  tile?: string
  /** The host's picture of the number's deck, a URL. A plain ring without one. */
  deck?: string
  /** The slot the next equip fills: its orange row, reported as `aria-pressed`. */
  selected?: boolean
  onSelect?: () => void
  /** Present for a filled slot: the unequip button shown while the row is hovered or holds the keyboard's focus. */
  onUnequip?: () => void
  /** The unequip button's glyph, 10px. A cross by default. */
  unequipIcon?: ReactNode
  /** A sound name the host's UI sound root plays on the unequip button. */
  unequipSound?: string
  /** The name an empty slot reads. `None` by default. */
  emptyLabel?: string
  /** The unequip button's accessible name. `Unequip <name>` by default. */
  unequipLabel?: string
  className?: string
}

const cross = (
  <svg width={10} height={10} viewBox="0 0 10 10" fill="none" focusable="false" aria-hidden="true">
    <path d="M1 1l8 8M9 1L1 9" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" />
  </svg>
)

/**
 * An emote slot of the Explorer's Backpack (Figma's emote-slot): the slot's number on its deck, the emote's name and
 * its picture, orange while it is the slot the next equip fills. The row itself is one button; its unequip button is
 * a button beside it, so each is reachable on its own.
 */
export function EmoteSlot({
  number,
  name,
  thumbnail,
  rarity = 'base',
  tile,
  deck,
  selected = false,
  onSelect,
  onUnequip,
  unequipIcon,
  unequipSound,
  emptyLabel = 'None',
  unequipLabel,
  className
}: EmoteSlotProps) {
  const [failed, setFailed] = useState<string | null>(null)
  const filled = name != null
  return (
    <div
      className={[styles.root, selected && styles.selected, className].filter(Boolean).join(' ')}
      data-state={filled ? 'filled' : 'empty'}
    >
      <button
        type="button"
        className={styles.main}
        aria-label={`${number} ${filled ? name : emptyLabel}`}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <span className={styles.fill} aria-hidden="true" />
        <span
          className={[styles.deck, deck == null && styles.plainDeck].filter(Boolean).join(' ')}
          style={deck != null ? ({ '--emote-slot-deck': `url("${deck}")` } as CSSProperties) : undefined}
        >
          {number}
        </span>
        <span className={styles.name}>{filled ? name : emptyLabel}</span>
        <span
          className={[styles.preview, rarityStyles.tone, filled && tile == null && styles.plainTile].filter(Boolean).join(' ')}
          data-rarity={filled ? rarity : undefined}
          style={filled && tile != null ? ({ '--emote-slot-tile': `url("${tile}")` } as CSSProperties) : undefined}
          aria-hidden="true"
        >
          {filled &&
            (typeof thumbnail === 'string'
              ? thumbnail !== '' &&
                failed !== thumbnail && (
                  <img className={styles.picture} src={thumbnail} alt="" onError={() => setFailed(thumbnail)} />
                )
              : thumbnail != null && <span className={styles.picture}>{thumbnail}</span>)}
          <span className={styles.outline} />
        </span>
      </button>
      {onUnequip != null && filled && (
        <button
          type="button"
          className={styles.unequip}
          aria-label={unequipLabel ?? `Unequip ${name}`}
          data-ui-sound={unequipSound}
          onClick={onUnequip}
        >
          {unequipIcon ?? cross}
        </button>
      )}
    </div>
  )
}
