import { describe, it, expect, vi } from 'vitest'

const kernelFetch = vi.hoisted(() => vi.fn())
vi.mock('../../bridge-scene/src/bevy-api', () => ({ BevyApi: { kernelFetch } }))

const { signed, signedBodyWithState, signedWithState } = await import('../../bridge-scene/src/http')

describe('bridge population state', () => {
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
})

describe('bridge signed requests', () => {
  it("sends a request's own headers beside its content type", async () => {
    kernelFetch.mockResolvedValue({ ok: true, status: 200, body: '' })
    await signed('https://social.example.org/v1/things', 'POST', { a: 1 }, { 'Idempotency-Key': 'key-1' })
    expect(kernelFetch).toHaveBeenLastCalledWith(
      expect.objectContaining({ init: { method: 'POST', body: '{"a":1}', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' } } })
    )
    await signed('https://social.example.org/v1/things')
    expect(kernelFetch).toHaveBeenLastCalledWith(expect.objectContaining({ init: { method: 'GET', headers: { 'Content-Type': 'application/json' } } }))
  })
})
