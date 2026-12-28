import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchHighlighted, placeOnline } from '../features/lobby/lobbyApi'
import { fetchDestinations, placePlayers } from '../features/places/placesApi'
import { countFrom, populationState, withKnownCounts } from '../features/places/population'

const row = (over: Record<string, unknown> = {}) => ({ id: 'p1', title: 'Plaza', positions: ['0,0'], base_position: '0,0', user_count: 0, ...over })

function answer(state: string | null, rows: unknown[]): void {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(url)
      return new Response(JSON.stringify({ ok: true, total: rows.length, data: rows }), { status: 200, headers: state ? { 'x-population-state': state } : {} })
    })
  )
  answer.urls = urls
}
answer.urls = [] as string[]

afterEach(() => vi.unstubAllGlobals())

describe('the population state of a response', () => {
  it('is one of three words, or none', () => {
    const headers = (value: string | null): Headers => new Headers(value != null ? { 'X-Population-State': value } : {})
    expect(populationState(headers('fresh'))).toBe('fresh')
    expect(populationState(headers('stale'))).toBe('stale')
    expect(populationState(headers('unavailable'))).toBe('unavailable')
    expect(populationState(headers('other'))).toBeNull()
    expect(populationState(headers(null))).toBeNull()
    expect(populationState(undefined)).toBeNull()
  })

  it('reads the plain object a serialized Headers becomes, in any case', () => {
    expect(populationState({ 'X-Population-State': 'unavailable' })).toBe('unavailable')
    expect(populationState({ 'x-population-state': 'stale' })).toBe('stale')
    expect(populationState({ 'x-population-state': 'nope' })).toBeNull()
    expect(populationState({})).toBeNull()
  })

  it('shows a count as unknown only for an unavailable population', () => {
    expect(countFrom(0, 'unavailable')).toBeNull()
    expect(countFrom(0, 'stale')).toBe(0)
    expect(countFrom(0, null)).toBe(0)
    expect(countFrom(null, 'fresh')).toBeNull()
  })

  it('leaves the counts unknown only when the population is unavailable', () => {
    const rows = [row(), row({ id: 'p2', user_count: 4 })]
    expect(withKnownCounts(rows, 'unavailable').map((r) => r.user_count)).toEqual([null, null])
    expect(withKnownCounts(rows, 'stale')).toBe(rows)
    expect(withKnownCounts(rows, 'fresh')).toBe(rows)
    expect(withKnownCounts(rows, null)).toBe(rows)
  })
})

describe('the places a client reads while the population is unavailable', () => {
  it('shows no player count for the browse list, never 0', async () => {
    answer('unavailable', [row()])
    const page = await fetchDestinations({ limit: 5 })
    expect(placePlayers(page.data[0]!)).toBeNull()
    expect(answer.urls).toHaveLength(1)
    expect(answer.urls[0]).toContain('/destinations')
  })

  it('shows no number for the lobby cards, whatever roster comes with them', async () => {
    answer('unavailable', [row({ connected_addresses: ['0xa', '0xb'] })])
    const [place] = await fetchHighlighted({ fresh: true })
    expect(placeOnline(place!)).toBeNull()
    // the lobby asks for the wallets, so the answer can tell unknown (null) from an empty list
    expect(answer.urls).toHaveLength(1)
    expect(answer.urls[0]).toContain('with_connected_users=true')
  })

  it('keeps the numbers of a fresh answer, an empty place included', async () => {
    answer('fresh', [row({ user_count: 0 }), row({ id: 'p2', user_count: 6 })])
    const places = await fetchHighlighted({ fresh: true })
    expect(places.map((p) => placeOnline(p))).toEqual([0, 6])
  })
})
