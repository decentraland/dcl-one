import { describe, expect, it } from 'vitest'
import { FREE_SLOTS, planOutfitDeletion } from '../engine/outfitDeletion'
import type { OutfitSlot } from '../engine/protocol'

const grey = { color: { r: 0.5, g: 0.5, b: 0.5, a: 1 } }
const outfit = { bodyShape: '', eyes: grey, hair: grey, skin: grey, wearables: [], forceRender: [] }
const first = { slot: FREE_SLOTS - 1, outfit }
const second = { slot: FREE_SLOTS, outfit }
const third = { slot: FREE_SLOTS + 1, outfit }
const outfits: OutfitSlot[] = [first, second, third]
const request = { kind: 'deleteOutfit', slot: second.slot } as const

describe('deleting a saved outfit', () => {
  it('should keep the row when the selected slot is missing', () => {
    expect(planOutfitDeletion([first, third], { ...request, clearExtraSlots: true }, [])).toBe('missing')
  })

  it('should ask before clearing other outfits after a NAME transfer', () => {
    expect(planOutfitDeletion(outfits, request, [])).toBe('confirmRow')
  })

  it('should clear only the confirmed second row without a NAME', () => {
    expect(planOutfitDeletion(outfits, { ...request, clearExtraSlots: true }, [])).toEqual({
      remaining: [first],
      removed: [second.slot, third.slot]
    })
  })

  it.each([{ names: undefined }, { names: ['mine'] }])('should limit a row request to one outfit (%j)', ({ names }) => {
    expect(planOutfitDeletion(outfits, { ...request, clearExtraSlots: true }, names)).toEqual({
      remaining: [first, third],
      removed: [second.slot]
    })
  })

  it('should never clear the second row for a first-row request', () => {
    expect(planOutfitDeletion(outfits, { ...request, slot: first.slot, clearExtraSlots: true }, [])).toEqual({
      remaining: [second, third],
      removed: [first.slot]
    })
  })
})
