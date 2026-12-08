
import { HIDES_ORDER } from './avatarHides'
import { isCompatible } from './bodyShape'

export interface RollItem {
  urn: string
  category: string
  bodyShapes?: string[]
  isSmart?: boolean
  hides?: string[]
}

export const OPTIONAL_INCLUDE_CHANCE = 0.75

export const SKIN_INCLUDE_CHANCE = 0.2

export const CUSTOM_PRIORITY_CHANCE = 0.8

export const MAX_REPICK_ROUNDS = 3

export const OUTFIT_CATEGORIES = HIDES_ORDER.filter((category) => category !== 'body_shape')

const OPTIONAL_CATEGORIES = new Set(['facial_hair', 'hat', 'mask', 'tiara', 'helmet', 'earring', 'eyewear', 'top_head', 'hands_wear'])
const FEMALE_EXCLUDED_CATEGORIES = new Set(['facial_hair'])
const FEMALE_BODY_SHAPE = /:base-avatars:basefemale$/i

export function rollCategories(bodyShape: string): string[] {
  const female = FEMALE_BODY_SHAPE.test(bodyShape)
  return OUTFIT_CATEGORIES.filter((category) => !(female && FEMALE_EXCLUDED_CATEGORIES.has(category)))
}

export function isCoreCategory(category: string): boolean {
  return category !== 'skin' && !OPTIONAL_CATEGORIES.has(category)
}

export function isBaseWearable(urn: string): boolean {
  return urn.includes(':base-avatars:')
}

function includeChance(category: string): number {
  if (category === 'skin') return SKIN_INCLUDE_CHANCE
  return OPTIONAL_CATEGORIES.has(category) ? OPTIONAL_INCLUDE_CHANCE : 1
}

interface CategoryPool {
  custom: RollItem[]
  base: RollItem[]
  preferred: number
}

export function resolveConflicts(picks: ReadonlyMap<string, RollItem>): { dropped: string[]; hidden: Set<string> } {
  const kept = new Set<string>()
  const hidden = new Set<string>()
  const dropped: string[] = []
  for (const category of OUTFIT_CATEGORIES) {
    const item = picks.get(category)
    if (item == null) continue
    const hides = item.hides ?? []
    if (hidden.has(category) || hides.some((h) => kept.has(h))) {
      dropped.push(category)
      continue
    }
    kept.add(category)
    for (const h of hides) hidden.add(h)
  }
  return { dropped, hidden }
}

export class OutfitRandomizer {
  private readonly pools = new Map<string, CategoryPool>()
  private bodyShape = ''

  constructor(private readonly random: () => number = Math.random) {}

  private get isFemale(): boolean {
    return FEMALE_BODY_SHAPE.test(this.bodyShape)
  }

  buildCatalog(baseItems: readonly RollItem[], bodyShape: string): void {
    this.pools.clear()
    this.bodyShape = bodyShape
    for (const item of baseItems) if (isBaseWearable(item.urn) && this.isUsable(item)) this.pool(item.category).base.push(item)
  }

  chooseCategories(ownedTotals: ReadonlyMap<string, number>): string[] {
    const chosen: string[] = []
    for (const category of OUTFIT_CATEGORIES) {
      if (this.isFemale && FEMALE_EXCLUDED_CATEGORIES.has(category)) continue
      const pool = this.pools.get(category)
      const hasEntries = pool != null && pool.custom.length + pool.base.length > 0
      if (!hasEntries && (ownedTotals.get(category) ?? 0) === 0) continue
      if (this.random() >= includeChance(category)) continue
      chosen.push(category)
    }
    return chosen
  }

  pickIndex(count: number): number {
    return Math.min(count - 1, Math.floor(this.random() * count))
  }

  addOwnedPage(category: string, page: readonly RollItem[], preferredIndex: number): void {
    page.forEach((item, i) => {
      if (item.category !== category || isBaseWearable(item.urn) || !this.isUsable(item)) return
      const pool = this.pool(category)
      if (i === preferredIndex) pool.preferred = pool.custom.length
      pool.custom.push(item)
    })
  }

  roll(chosen: readonly string[]): RollItem[] {
    const picks = new Map<string, RollItem>()
    for (const category of chosen) {
      const pool = this.pools.get(category)
      const item = pool != null ? this.pickFrom(pool, null) : undefined
      if (item != null) picks.set(category, item)
    }
    const tried = new Set([...picks.values()].map((item) => item.urn))
    for (let round = 0; round <= MAX_REPICK_ROUNDS; round++) {
      const { dropped, hidden } = resolveConflicts(picks)
      let repicked = false
      for (const category of dropped) {
        picks.delete(category)
        const pool = this.pools.get(category)
        if (round === MAX_REPICK_ROUNDS || pool == null || !isCoreCategory(category) || hidden.has(category)) continue
        const item = this.pickFrom(pool, tried)
        if (item == null) continue
        picks.set(category, item)
        tried.add(item.urn)
        repicked = true
      }
      if (!repicked) break
    }
    return [...picks.values()]
  }

  private pool(category: string): CategoryPool {
    let pool = this.pools.get(category)
    if (pool == null) {
      pool = { custom: [], base: [], preferred: -1 }
      this.pools.set(category, pool)
    }
    return pool
  }

  private isUsable(item: RollItem): boolean {
    if (item.category === 'body_shape' || item.isSmart === true) return false
    if (this.isFemale && FEMALE_EXCLUDED_CATEGORIES.has(item.category)) return false
    return isCompatible(item, this.bodyShape || undefined)
  }

  private pickFrom(pool: CategoryPool, tried: ReadonlySet<string> | null): RollItem | undefined {
    const preferCustom = this.random() < CUSTOM_PRIORITY_CHANCE
    if (preferCustom && tried == null && pool.preferred >= 0) return pool.custom[pool.preferred]
    const [preferred, fallback] = preferCustom ? [pool.custom, pool.base] : [pool.base, pool.custom]
    return this.pickUntried(preferred, tried) ?? this.pickUntried(fallback, tried)
  }

  private pickUntried(items: readonly RollItem[], tried: ReadonlySet<string> | null): RollItem | undefined {
    const remaining = tried == null ? items : items.filter((item) => !tried.has(item.urn))
    return remaining.length > 0 ? remaining[this.pickIndex(remaining.length)] : undefined
  }
}
