
const HOUR_MS = 60 * 60 * 1000

export type SaleWhen<Key extends string = string> =
  { kind: 'preset'; key: Key; hours: number } | { kind: 'range'; from: number; to: number }

export function startOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function endOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(23, 59, 59, 999)
  return d.getTime()
}

/** The window the signed terms carry: a preset runs from now; a range starting today starts now, a later one at its first day's midnight, and every range ends at its last day's end. */
export function windowOf(when: SaleWhen, now: number): { startsAtMs: number | undefined; endsAtMs: number } {
  if (when.kind === 'preset') return { startsAtMs: undefined, endsAtMs: now + when.hours * HOUR_MS }
  const start = startOfDay(when.from)
  return { startsAtMs: start > now ? start : undefined, endsAtMs: endOfDay(when.to) }
}
