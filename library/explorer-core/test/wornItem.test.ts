import { describe, expect, it } from 'vitest'
import { isWornItem } from '../engine/wornItem'

const ITEM = 'urn:decentraland:off-chain:base-avatars:Espadrilles'
const COLLECTIBLE = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000bb:1'

describe('isWornItem', () => {
  it.each([
    ['the same urn', ITEM, ITEM],
    ['another case', ITEM.toLowerCase(), ITEM],
    ['a token of the item', `${COLLECTIBLE}:7`, COLLECTIBLE]
  ])('should match %s', (_name, worn, item) => {
    expect(isWornItem(worn, item)).toBe(true)
  })

  it('should not match an item whose id starts with the same digits', () => {
    expect(isWornItem(`${COLLECTIBLE}0`, COLLECTIBLE)).toBe(false)
  })
})
