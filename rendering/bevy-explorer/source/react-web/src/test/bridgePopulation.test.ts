import { describe, it, expect, vi } from 'vitest'
import { populationState, withKnownCounts } from '@explorer-core/features/places/population'

const kernelFetch = vi.hoisted(() => vi.fn())
vi.mock('../../bridge-scene/src/bevy-api', () => ({ BevyApi: { kernelFetch } }))

const { signedBodyWithState, signedWithState } = await import('../../bridge-scene/src/http')

describe('bridge population state', () => {
  it('reads the state from a Headers object or from the plain object it becomes', () => {
    expect(populationState(new Headers({ 'X-Population-State': 'unavailable' }))).toBe('unavailable')
    expect(populationState({ 'x-population-state': 'stale' })).toBe('stale')
    expect(populationState({ 'X-Population-State': 'fresh' })).toBe('fresh')
    expect(populationState({ 'x-population-state': 'other' })).toBeNull()
    expect(populationState(undefined)).toBeNull()
  })

  it('returns the state with the answer of a signed read', async () => {
    kernelFetch.mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify({ data: [{ id: 'a' }] }), headers: new Headers({ 'x-population-state': 'unavailable' }) })
    await expect(signedWithState('https://places.example.org/api/places')).resolves.toEqual({ data: [{ id: 'a' }], population: 'unavailable' })
  })

  it('returns the state of an answer the engine serialized to a plain object, and null of one with no headers', async () => {
    kernelFetch.mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify({ total: 1 }), headers: { 'X-Population-State': 'stale' } })
    await expect(signedBodyWithState('https://places.example.org/api/destinations')).resolves.toEqual({ body: { total: 1 }, population: 'stale' })
    kernelFetch.mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify({ total: 1 }) })
    await expect(signedBodyWithState('https://places.example.org/api/destinations')).resolves.toEqual({ body: { total: 1 }, population: null })
  })

  it('hides the counts only when the population is unavailable', () => {
    const rows = [{ user_count: 0 }, { user_count: 3 }]
    expect(withKnownCounts(rows, 'unavailable')).toEqual([{ user_count: null }, { user_count: null }])
    expect(withKnownCounts(rows, 'stale')).toBe(rows)
    expect(withKnownCounts(rows, null)).toBe(rows)
  })
})
