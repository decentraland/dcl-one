// What the places and events services say about the live counts in a response: the `X-Population-State`
// header. `unavailable` means the counts in the body are not a reading of the population, so a client
// shows none (never 0). Routes that carry no count do not send it (null). The one reader of the header
// for the HUD, the bridge scene and Sites; `library/web-core` may not import this core and keeps its own (`apps/sites/src/data/lib/catalyst/population.test.ts` pins both to the same answers).

export type PopulationState = 'fresh' | 'stale' | 'unavailable'

const POPULATION_STATE_HEADER = 'x-population-state'

/** The state in a response's headers: a `Headers`, or the plain object a `Headers` becomes once serialized
 *  (the engine's fetch answer). */
export function populationState(headers: unknown): PopulationState | null {
  let value: unknown
  if (headers != null && typeof (headers as { get?: unknown }).get === 'function') {
    value = (headers as { get(name: string): unknown }).get(POPULATION_STATE_HEADER)
  } else if (headers != null && typeof headers === 'object') {
    value = Object.entries(headers).find(([name]) => name.toLowerCase() === POPULATION_STATE_HEADER)?.[1]
  }
  return value === 'fresh' || value === 'stale' || value === 'unavailable' ? value : null
}

/** A live count as shown: unknown (`null`) when the response that carried it says the population is unavailable. */
export function countFrom(count: number | null | undefined, state: PopulationState | null): number | null {
  return state === 'unavailable' ? null : (count ?? null)
}

/** The rows with `user_count` unknown (null) when the response said the population is unavailable. */
export function withKnownCounts<T extends { user_count?: number | null }>(rows: T[], state: PopulationState | null): T[] {
  return state === 'unavailable' ? rows.map((row) => ({ ...row, user_count: null })) : rows
}
