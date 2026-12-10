import type { CSSProperties } from 'react'
import { CardImage } from '../CardImage/CardImage'
import type { RarityTagRarity } from '../RarityTag/RarityTag'
import styles from './ItemThumb.module.css'

export type ItemThumbProps = {
  /** The real item image, contained and centred. A missing or failing image shows the shared image icon. */
  image?: string | null
  /** Its rarity: that rarity's glows and shine. Base, or none, is the gray glow. */
  rarity?: RarityTagRarity
  /** Width and height in px (default 56, Figma's size=small). The radius, the glows and the 1px shine keep their look. */
  size?: number
  /** The image's text alternative. Empty by default: the thumbnail sits beside the item's name. */
  alt?: string
  className?: string
}

/**
 * The image of Figma's item-card with its rarity glow, at any size and without the card's flap or badges: a search
 * row's thumbnail (ResultsAssetEntry, 56px) or the product page's collection picture (32px).
 */
export function ItemThumb({ image, rarity, size = 56, alt = '', className }: ItemThumbProps) {
  return (
    <span
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-rarity={rarity}
      style={size === 56 ? undefined : ({ '--item-thumb-size': `${size}px` } as CSSProperties)}
    >
      <CardImage src={image} alt={alt} fit="contain" className={styles.image} />
    </span>
  )
}
