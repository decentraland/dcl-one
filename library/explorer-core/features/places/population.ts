// What the places and events services say about the live counts in a response: the `X-Population-State`
// header. `unavailable` means the counts in the body are not a reading of the population, so a client
// shows none (never 0). Routes that carry no count do not send it (null).

export type PopulationState = 'fresh' | 'stale' | 'unavailable'

export const POPULATION_STATE_HEADER = 'x-population-state'

export function populationState(headers: { get(name: string): string | null } | null | undefined): PopulationState | null {
  const value = headers?.get(POPULATION_STATE_HEADER)
  return value === 'fresh' || value === 'stale' || value === 'unavailable' ? value : null
}

/** The rows with `user_count` unknown (null) when the response said the population is unavailable. */
export function withKnownCounts<T extends { user_count?: number | null }>(rows: T[], state: PopulationState | null): T[] {
  return state === 'unavailable' ? rows.map((row) => ({ ...row, user_count: null })) : rows
}
