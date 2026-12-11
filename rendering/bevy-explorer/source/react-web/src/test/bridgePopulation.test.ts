import { describe, it, expect, vi } from 'vitest'

const kernelFetch = vi.hoisted(() => vi.fn())
vi.mock('../../bridge-scene/src/bevy-api', () => ({ BevyApi: { kernelFetch } }))

const { populationOf, signedWithState, withKnownCounts } = await import('../../bridge-scene/src/http')

describe('bridge population state', () => {
  it('reads the state from a Headers object or from the plain object it becomes', () => {
    expect(populationOf(new Headers({ 'X-Population-State': 'unavailable' }))).toBe('unavailable')
    expect(populationOf({ 'x-population-state': 'stale' })).toBe('stale')
    expect(populationOf({ 'X-Population-State': 'fresh' })).toBe('fresh')
    expect(populationOf({ 'x-population-state': 'other' })).toBeNull()
    expect(populationOf(undefined)).toBeNull()
  })

  it('returns the state with the answer of a signed read', async () => {
    kernelFetch.mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify({ data: [{ id: 'a' }] }), headers: new Headers({ 'x-population-state': 'unavailable' }) })
    await expect(signedWithState('https://places.example.org/api/places')).resolves.toEqual({ data: [{ id: 'a' }], population: 'unavailable' })
  })

  it('hides the counts only when the population is unavailable', () => {
    const rows = [{ user_count: 0 }, { user_count: 3 }]
    expect(withKnownCounts(rows, 'unavailable')).toEqual([{ user_count: null }, { user_count: null }])
    expect(withKnownCounts(rows, 'stale')).toBe(rows)
    expect(withKnownCounts(rows, null)).toBe(rows)
  })
})
