// from: ui@8a63476:src/components/Blockie/Blockie.tsx (decentraland-ui's Blockie: a lowercased seed, 6 cells a side,
//       the fixed #3149de/#e449c2 palette) over ethereum-blockies@0.1.1:blockies.js (the xorshift pattern, MIT).
//       Copyright 2020 Metaverse Holdings Ltd. (decentraland-ui), Apache-2.0.

/** The cells a side of a member's blockie, as decentraland-ui drew it. */
export const BLOCKIE_CELLS = 6

/**
 * The cells of a seed's blockie, row by row: 0 is the background, 1 and 2 the foreground, which decentraland-ui's palette
 * paints in one colour. The seed is lowercased, so an address gives the same blockie in any letter case. The left half
 * is random and the right half mirrors it.
 */
export function blockieCells(seed: string): number[] {
  const state = [0, 0, 0, 0]
  const text = seed.toLowerCase()
  for (let i = 0; i < text.length; i++)
    state[i % 4] = ((state[i % 4]! << 5) - state[i % 4]! + text.charCodeAt(i)) | 0
  const random = () => {
    const t = state[0]! ^ (state[0]! << 11)
    state[0] = state[1]!
    state[1] = state[2]!
    state[2] = state[3]!
    state[3] = state[3]! ^ (state[3]! >> 19) ^ t ^ (t >> 8)
    return (state[3]! >>> 0) / ((1 << 31) >>> 0)
  }
  const half = Math.ceil(BLOCKIE_CELLS / 2)
  const cells: number[] = []
  for (let y = 0; y < BLOCKIE_CELLS; y++) {
    const row: number[] = []
    for (let x = 0; x < half; x++) row.push(Math.floor(random() * 2.3))
    cells.push(...row, ...row.slice(0, BLOCKIE_CELLS - half).reverse())
  }
  return cells
}

/** One SVG path with a unit square for each foreground cell of the seed's blockie, in a 6 × 6 view box. */
export function blockiePath(seed: string): string {
  return blockieCells(seed)
    .map((cell, i) => (cell ? `M${i % BLOCKIE_CELLS} ${Math.floor(i / BLOCKIE_CELLS)}h1v1h-1z` : ''))
    .join('')
}
