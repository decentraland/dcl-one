import type { DeleteOutfitRequest, OutfitSlot } from './protocol'

// The catalyst takes slots 5 to 9 only with a name the deployer owns.
export const FREE_SLOTS = 5

/** Only a successful lookup with no NAME can require a row confirmation. Guests and failed
 * lookups use undefined and never expand a deletion beyond the selected slot. */
export function planOutfitDeletion(
  outfits: OutfitSlot[],
  request: DeleteOutfitRequest,
  names: string[] | undefined
): 'missing' | 'confirmRow' | { remaining: OutfitSlot[]; removed: number[] } {
  if (!outfits.some((o) => o.slot === request.slot)) return 'missing'
  const withoutName = request.slot >= FREE_SLOTS && names?.length === 0
  const clearExtras = withoutName && request.clearExtraSlots === true
  const remove = (o: OutfitSlot): boolean => (clearExtras ? o.slot >= FREE_SLOTS : o.slot === request.slot)
  const remaining = outfits.filter((o) => !remove(o))
  if (withoutName && remaining.some((o) => o.slot >= FREE_SLOTS)) return 'confirmRow'
  return { remaining, removed: outfits.filter(remove).map((o) => o.slot) }
}
