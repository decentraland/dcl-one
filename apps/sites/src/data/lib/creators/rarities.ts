// Rarity constants shared by every rarity control (pill, select, forms).
export const RARITIES = ['unique', 'mythic', 'exotic', 'legendary', 'epic', 'rare', 'uncommon', 'common'] as const

export type RarityName = (typeof RARITIES)[number]

export const DEFAULT_RARITY: RarityName = 'epic'

/** Max supply per rarity (legacy Rarity.getMaxSupply). */
export const RARITY_MAX_SUPPLY: Record<RarityName, number> = {
  unique: 1,
  mythic: 10,
  exotic: 50,
  legendary: 100,
  epic: 1000,
  rare: 5000,
  uncommon: 10000,
  common: 100000
}

export function isRarity(value: string | null | undefined): value is RarityName {
  return !!value && (RARITIES as readonly string[]).includes(value)
}

export function getRarityMaxSupply(rarity: string | null | undefined): number | undefined {
  return isRarity(rarity) ? RARITY_MAX_SUPPLY[rarity] : undefined
}

/** Compact supply for labels: 100 → "100", 1000 → "1K", 100000 → "100K". */
export function formatSupply(supply: number): string {
  if (supply >= 1000 && supply % 1000 === 0) return `${supply / 1000}K`
  return String(supply)
}

/** "(100)" / "(1K)" — a rarity's max supply as every list shows it beside the rarity's name. */
export function formatRaritySupply(rarity: string | null | undefined): string | undefined {
  const supply = getRarityMaxSupply(rarity)
  return supply === undefined ? undefined : `(${formatSupply(supply)})`
}

/**
 * One entry of builder-api `GET /rarities`: the rarity plus `prices` — its USD price and the MANA
 * price the RaritiesWithOracle contract rates it at. Both are wei strings.
 */
export type BlockchainRarity = {
  id: string
  name: string
  price: string
  maxSupply: string
  prices?: {
    MANA: string
    USD: string
  }
}
