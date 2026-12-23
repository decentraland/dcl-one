export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error('no values to take a median of')
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** Visits whose growth is left out: the caches fill in them. */
export const WARMUP_VISITS = 2

export interface Growth {
  /** From the first visit after the warm-up to the last one. */
  total: number
  /** The median of the slopes between every two of those visits, so one odd visit moves it little. */
  perVisit: number
  /** The visits it is taken over. */
  visits: number
}

/** How much a value grew from visit to visit; undefined with fewer than three after the warm-up, or
 *  with one that was not read. */
export function growth(values: readonly (number | null)[]): Growth | undefined {
  const warm = values.slice(WARMUP_VISITS)
  if (warm.length < 3 || !warm.every((value): value is number => value !== null)) return undefined
  const slopes = warm.flatMap((from, i) => warm.slice(i + 1).map((to, j) => (to - from) / (j + 1)))
  return { total: warm.at(-1)! - warm[0]!, perVisit: median(slopes), visits: warm.length }
}
