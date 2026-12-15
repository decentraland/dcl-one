import { describe, expect, it } from 'vitest'
import { BLOCKIE_CELLS, blockieCells, blockiePath } from './blockie'

// The cells ethereum-blockies@0.1.1 draws for these seeds at size 6 (its seedrand, then createImageData(6)), which is
// what decentraland-ui's Blockie painted with its fixed palette.
const ORIGINAL: Record<string, number[]> = {
  '0x0000000000000000000000000000000000000001': [
    2, 1, 1, 1, 1, 2, 1, 2, 0, 0, 2, 1, 1, 0, 2, 2, 0, 1, 1, 0, 0, 0, 0, 1, 2, 0, 0, 0, 0, 2, 2, 2, 1, 1, 2, 2
  ],
  '0xabcdef0123456789abcdef0123456789abcdef01': [
    0, 0, 1, 1, 0, 0, 0, 2, 1, 1, 2, 0, 2, 0, 1, 1, 0, 2, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0, 1
  ]
}

describe('when a seed is turned into a blockie', () => {
  it('should draw the cells ethereum-blockies draws for it', () => {
    for (const [seed, cells] of Object.entries(ORIGINAL)) expect(blockieCells(seed)).toEqual(cells)
  })

  it('should draw the same blockie for an address in any letter case', () => {
    expect(blockieCells('0xABCDEF0123456789AbCdEf0123456789aBcDeF01')).toEqual(
      ORIGINAL['0xabcdef0123456789abcdef0123456789abcdef01']
    )
  })

  it('should mirror each row', () => {
    const cells = blockieCells('0x0000000000000000000000000000000000000001')
    for (let y = 0; y < BLOCKIE_CELLS; y++) {
      const row = cells.slice(y * BLOCKIE_CELLS, (y + 1) * BLOCKIE_CELLS)
      expect(row).toEqual([...row].reverse())
    }
  })

  it('should draw a unit square at each foreground cell and none elsewhere', () => {
    for (const [seed, cells] of Object.entries(ORIGINAL)) {
      const path = blockiePath(seed)
      const squares = [...path.matchAll(/M(\d) (\d)h1v1h-1z/g)]
      expect(squares.map((square) => square[0]).join('')).toBe(path)
      const drawn = squares.map(([, x, y]) => `${x},${y}`)
      const foreground = cells.flatMap((cell, i) => (cell ? [`${i % BLOCKIE_CELLS},${Math.floor(i / BLOCKIE_CELLS)}`] : []))
      expect(drawn).toEqual(foreground)
    }
  })
})
