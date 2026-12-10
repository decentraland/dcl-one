// Emotes wheel — 10 EmoteSlot cards arranged radially (the card shape tilts outward,
// its silhouette + number stay upright). The centre shows the hovered emote and the hints, and is
// one button over the whole hole that opens the Backpack's Emotes tab. Click a card, or press its
// number, to play it. Built from the Figma-matched EmoteSlot (node 10386-4701).

import { useId, useState } from 'react'
import { catalystThumbUrl } from '@explorer-core/lib/identity'
import { isEditableTarget } from '../../lib/bindingLabels'
import { useWindowKeyDown } from '../../lib/useWindowKeyDown'
import { EmoteSlot } from './EmoteSlot'
import type { EmotesState } from '../session/useEngineSession'
import closeIcon from '../../assets/chat/close-thin.png'
import styles from './EmotesWheel.module.css'
import { MaskIcon } from '@dcl/one-ui'

const CENTER = 257 // wheel viewport is 514×514 (then HUD-scaled)
const RADIUS = 182 // centre → slot centre
const CARD_W = 134
const DIGIT_KEY = /^Digit(\d)$/ // the physical top-row keys, whatever the layout prints on them

export function EmotesWheel({
  emotes,
  onCustomise
}: {
  emotes: EmotesState
  /** Open the Backpack on the Emotes tab ("Customise [E]"). */
  onCustomise?: () => void
}): React.JSX.Element | null {
  const [hover, setHover] = useState<number | null>(null)
  const hintId = useId()

  // The wheel's own keys, live only while it is open. E (the on-screen "[E]" shortcut) opens the
  // Backpack's Emotes tab. A top-row digit plays that slot's emote, which closes the wheel: the
  // engine binds its quick emotes to the numpad alone (the top-row digits 1 to 4 are scene
  // actions), and those still arrive as QuickEmoteN (useEngineSession), so only the top row is
  // read here and no key plays twice.
  useWindowKeyDown(
    (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isEditableTarget(e.target)) return
      if (e.key === 'e' || e.key === 'E') {
        if (onCustomise == null) return
        e.preventDefault()
        onCustomise()
        return
      }
      const digit = DIGIT_KEY.exec(e.code)
      if (digit == null) return
      e.preventDefault() // the wheel owns the digits while open, held or not, filled slot or not
      if (e.repeat) return
      const emote = emotes.list.find((em) => em.slot === Number(digit[1]))
      if (emote) emotes.play(emote.urn)
    },
    { capture: false, enabled: emotes.open }
  )

  if (!emotes.open) return null

  // number 1 at top (−90°), clockwise; 0 sits just left of 1.
  const slots = Array.from({ length: 10 }, (_, k) => {
    const num = (k + 1) % 10
    return { k, num, deg: -90 + k * 36, emote: emotes.list.find((e) => e.slot === num) ?? null }
  })
  const hovered = hover != null ? emotes.list.find((e) => e.slot === hover) : null

  return (
    <div className={styles.backdrop} onClick={emotes.toggle}>
      <div className={styles.wheel} onClick={(e) => e.stopPropagation()}>
        <button type="button" className={styles.close} aria-label="Close emotes" onClick={emotes.toggle}>
          <MaskIcon src={closeIcon} size={14} />
        </button>

        {slots.map(({ num, deg, emote }) => {
          const rad = (deg * Math.PI) / 180
          const cx = CENTER + RADIUS * Math.cos(rad)
          const cy = CENTER + RADIUS * Math.sin(rad)
          return (
            <div
              key={num}
              role="button"
              aria-label={`Emote slot ${num}${emote ? `: ${emote.name}` : ''}`}
              data-ui-sound={emote ? undefined : 'off'}
              className={`${styles.slotPos} ${hover === num ? styles.slotHover : ''} ${emote ? '' : styles.slotEmpty}`.trim()}
              style={{ left: `${cx}px`, top: `${cy}px` }}
              onMouseEnter={() => emote && setHover(num)}
              onMouseLeave={() => setHover((h) => (h === num ? null : h))}
              onClick={() => emote && emotes.play(emote.urn)}
            >
              <EmoteSlot
                thumbnail={emote ? catalystThumbUrl(emote.urn) : undefined}
                rarity={emote?.rarity ?? 'base'}
                number={num}
                rotate={deg + 90}
                width={CARD_W}
                wheel
                highlighted={hover === num}
              />
            </div>
          )
        })}

        <button type="button" className={styles.center} aria-label="Customise [E]" aria-describedby={hintId} onClick={onCustomise}>
          <span className={styles.centerText}>
            <span className={styles.hoverName}>{hovered?.name ?? ' '}</span>
            <span className={styles.title}>EMOTES</span>
            <span className={styles.customise}>Customise [E]</span>
            <span id={hintId} className={styles.hint}>
              Hold <b>[b+num]</b> to run an emote while the wheel is closed
            </span>
          </span>
        </button>
      </div>
    </div>
  )
}
