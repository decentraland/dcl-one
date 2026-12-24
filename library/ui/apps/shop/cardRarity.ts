import type { RarityTagRarity } from '../../components/RarityTag/RarityTag'

/** The rarities the item-card (`ItemThumb`) draws a glow for. */
const CARD_RARITIES = new Set<string>([
  'base',
  'common',
  'uncommon',
  'rare',
  'epic',
  'legendary',
  'exotic',
  'mythic',
  'unique'
])

/** An item's rarity as the item-card takes it, whatever its letter case; undefined, the base gray, for any other. */
export function cardRarity(rarity: string | null | undefined): RarityTagRarity | undefined {
  const key = rarity?.toLowerCase()
  return key && CARD_RARITIES.has(key) ? (key as RarityTagRarity) : undefined
}
