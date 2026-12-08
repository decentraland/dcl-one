import type { CSSProperties } from 'react'
import { theme } from '../../foundations/theme'
import { textClasses } from '../../text-styles'
import styles from './RarityTag.module.css'

const { neutrals, rarities } = theme.palette

export type RarityTagRarity = 'base' | Exclude<keyof typeof rarities, `${string}Light`>

export type RarityTagProps = {
  rarity: RarityTagRarity
  /** The localized name of the rarity. */
  label: string
  appearance?: 'solid' | 'semi-transparent'
  viewport?: 'desktop' | 'mobile'
  /** Supply counts as whole numbers. Invalid or incomplete counts are omitted. */
  count?: Readonly<{ minted: number; total: number; accessibleLabel?: string }>
}

export function RarityTag({
  rarity,
  label,
  appearance = 'solid',
  viewport = 'desktop',
  count
}: RarityTagProps) {
  // Base and Base Light use the same colors as Silver and Pearl in Figma.
  const palette = {
    '--rarity-fill': rarity === 'base' ? neutrals.silver : rarities[rarity],
    '--rarity-light': rarity === 'base' ? neutrals.pearl : rarities[`${rarity}Light`]
  } as CSSProperties
  const validCount =
    count &&
    Number.isSafeInteger(count.minted) &&
    Number.isSafeInteger(count.total) &&
    count.minted >= 0 &&
    count.total > 0 &&
    count.minted <= count.total
  const accessibleCount = count?.accessibleLabel?.trim()

  return (
    <span
      className={`${styles.root} ${viewport === 'mobile' ? textClasses.labelXsCaps : textClasses.labelSmCaps}`}
      data-appearance={appearance}
      data-viewport={viewport}
      style={palette}
    >
      <span>{label}</span>
      {validCount && (
        <>
          {' '}
          <bdi dir="ltr" aria-hidden={accessibleCount ? true : undefined}>
            {count.minted}/{count.total}
          </bdi>
          {accessibleCount && <span className={styles.visuallyHidden}>{accessibleCount}</span>}
        </>
      )}
    </span>
  )
}
