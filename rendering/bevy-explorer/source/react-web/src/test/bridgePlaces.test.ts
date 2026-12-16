import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PageToScene, SceneToPage, SearchPlacesRequest } from '@explorer-core/engine/protocol'

// The real http helpers run against a fake engine: only the engine's fetch is stubbed, so the population
// state is read from the answer's headers by the code the scene ships.
const { kernelFetch } = vi.hoisted(() => ({ kernelFetch: vi.fn() }))
vi.mock('../../bridge-scene/src/bevy-api', () => ({
  BevyApi: {
    kernelFetch,
    getServiceUrls: async () => ({ places: 'https://places.example.org', cameraReel: 'https://cameraReel.example.org' })
  }
}))

type Call = [url: string, method?: string, body?: unknown]
/** The requests the scene made, as the engine saw them. */
const calls = (): Call[] =>
  kernelFetch.mock.calls.map(([req]) => {
    const r = req as { url: string; init: { method: string; body?: string } }
    return [r.url, r.init.method, r.init.body != null ? JSON.parse(r.init.body) : undefined] as Call
  })
/** Queue the answer to the next request: a JSON body and, optionally, the population state header. */
const reply = (body: unknown, state: string | null = null): void => {
  kernelFetch.mockResolvedValueOnce({ ok: true, status: 200, body: JSON.stringify(body), headers: state != null ? new Headers({ 'x-population-state': state }) : new Headers() })
}
/** Every request answered with the same body, with no header. */
const replyAlways = (body: unknown): void => {
  kernelFetch.mockImplementation(async () => ({ ok: true, status: 200, body: JSON.stringify(body), headers: new Headers() }))
}

const { registerPlaces } = await import('../../bridge-scene/src/domains/places')

function fakeCtx(): { sent: SceneToPage[]; req: (msg: PageToScene) => Promise<void> } {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Array<(m: PageToScene) => unknown>>()
  const ctx: Ctx = {
    send: (m) => sent.push(m),
    on: (kind, h) => handlers.set(kind, [...(handlers.get(kind) ?? []), h as (m: PageToScene) => unknown]),
    push: () => {}
  }
  registerPlaces(ctx)
  return {
    sent,
    req: async (msg) => {
      await Promise.all((handlers.get(msg.kind) ?? []).map((h) => h(msg)))
    }
  }
}

const search = (over: Partial<SearchPlacesRequest> = {}): SearchPlacesRequest => ({
  kind: 'searchPlaces',
  request: 1,
  search: '',
  category: '',
  favorites: false,
  orderBy: 'most_active',
  offset: 0,
  limit: 50,
  ...over
})

beforeEach(() => {
  kernelFetch.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('bridge places', () => {
  it('reads the places covering parcels, and fills what the service leaves out', async () => {
    const h = fakeCtx()
    reply({ ok: true, data: [{ id: 'a', title: 'Plaza', positions: ['0,0', '1,0'], description: null, image: null, user_like: true }] })
    await h.req({ kind: 'getPlacesAt', request: 4, positions: ['0,0', '1,0'] })
    expect(calls().map((c) => c[0])).toEqual(['https://places.example.org/api/places?positions=0,0&positions=1,0&with_realms_detail=true'])
    expect(h.sent).toEqual([
      {
        kind: 'placesAt',
        request: 4,
        places: [{ id: 'a', title: 'Plaza', positions: ['0,0', '1,0'], base_position: '0,0', description: '', image: '', owner: null, user_like: true, contact_name: undefined, world_name: undefined }]
      }
    ])
  })

  it('leaves the counts unknown when the answer says the population is unavailable, and keeps them otherwise', async () => {
    const h = fakeCtx()
    const row = { id: 'a', title: 'Plaza', positions: ['0,0'], user_count: 0 }
    reply({ data: [row] }, 'unavailable')
    reply({ data: [row], total: 1 }, 'unavailable')
    reply({ data: [{ ...row, connected_addresses: null }] }, 'unavailable')
    await h.req({ kind: 'getPlacesAt', request: 1, positions: ['0,0'] })
    await h.req(search())
    await h.req({ kind: 'getPlace', requestId: 3, id: 'a' })
    expect(h.sent.map((m) => (m.kind === 'place' ? m.place?.user_count : (m as { places: Array<{ user_count?: number | null }> }).places[0]?.user_count))).toEqual([null, null, null])
    expect(calls().map((c) => c[0].split('?')[0])).toEqual(['https://places.example.org/api/places', 'https://places.example.org/api/destinations', 'https://places.example.org/api/destinations'])
    h.sent.length = 0
    reply({ data: [row] }, 'stale')
    await h.req({ kind: 'getPlacesAt', request: 2, positions: ['0,0'] })
    expect((h.sent[0] as { places: Array<{ user_count?: number | null }> }).places[0]?.user_count).toBe(0)
  })

  it('keeps the counts of an answer that sends no state', async () => {
    const h = fakeCtx()
    reply({ data: [{ id: 'a', title: 'Plaza', positions: ['0,0'], user_count: 5 }] })
    await h.req({ kind: 'getPlacesAt', request: 1, positions: ['0,0'] })
    expect((h.sent[0] as { places: Array<{ user_count?: number | null }> }).places[0]?.user_count).toBe(5)
  })

  it('builds the destinations query the services expect, and keeps the total', async () => {
    const h = fakeCtx()
    replyAlways({ data: [], total: 120 })
    await h.req(search({ search: 'sugar club', category: 'music', orderBy: 'like_score', offset: 100 }))
    await h.req(search({ favorites: true, category: 'music' }))
    // what the player typed stays one value
    await h.req(search({ search: 'a&only_favorites=true #b%c+d' }))
    const [first, favourites, typed] = calls().map((c) => c[0])
    expect(first).toBe(
      'https://places.example.org/api/destinations?search=sugar+club&offset=100&limit=50&order_by=like_score&order=desc&categories=music&with_realms_detail=true&only_sdk7=true'
    )
    expect(favourites).toBe('https://places.example.org/api/destinations?offset=0&limit=50&order_by=most_active&order=desc&with_realms_detail=true&only_sdk7=true&only_favorites=true')
    const query = new URLSearchParams(typed.split('?')[1])
    expect(query.get('search')).toBe('a&only_favorites=true #b%c+d')
    expect(query.has('only_favorites')).toBe(false)
    expect(h.sent[0]).toEqual({ kind: 'placeSearch', request: 1, places: [], total: 120 })
  })

  it('leaves an empty search and an empty category out of the query, which the service answers with no places', async () => {
    const h = fakeCtx()
    replyAlways({ data: [], total: 0 })
    await h.req(search())
    await h.req(search({ search: 'plaza' }))
    await h.req(search({ category: 'art' }))
    const [all, typed, category] = calls().map((c) => c[0].split('?')[1])
    expect(all).toBe('offset=0&limit=50&order_by=most_active&order=desc&with_realms_detail=true&only_sdk7=true')
    expect(typed).toBe('search=plaza&offset=0&limit=50&order_by=most_active&order=desc&with_realms_detail=true&only_sdk7=true')
    expect(category).toBe('offset=0&limit=50&order_by=most_active&order=desc&categories=art&with_realms_detail=true&only_sdk7=true')
  })

  it('votes and favourites with a PATCH, and reports a refusal as failed', async () => {
    const h = fakeCtx()
    reply({ likes: 4, dislikes: 1, user_like: true, user_dislike: false })
    reply({ favorites: 2, user_favorite: true })
    await h.req({ kind: 'setPlaceLike', request: 2, placeId: 'a b', like: true })
    await h.req({ kind: 'setPlaceFavorite', request: 3, placeId: 'a b', favorite: true })
    expect(calls()).toEqual([
      ['https://places.example.org/api/places/a%20b/likes', 'PATCH', { like: true }],
      ['https://places.example.org/api/places/a%20b/favorites', 'PATCH', { favorites: true }]
    ])
    expect(h.sent).toEqual([
      { kind: 'placeLike', request: 2, likes: 4, dislikes: 1, user_like: true, user_dislike: false },
      { kind: 'placeFavorite', request: 3, favorites: 2, user_favorite: true }
    ])
    kernelFetch.mockResolvedValueOnce({ ok: false, status: 401, statusText: 'Unauthorized', body: '' })
    await h.req({ kind: 'setPlaceLike', request: 5, placeId: 'a', like: null })
    expect(h.sent.at(-1)).toMatchObject({ kind: 'placeLike', request: 5, failed: true })
  })

  it("reads a page of a place's photos with their count", async () => {
    const h = fakeCtx()
    reply({ images: [{ id: 'p', url: 'https://x/p.jpg' }, { id: 'broken' }], maxImages: 7 })
    await h.req({ kind: 'getPlacePhotos', request: 6, placeId: 'plaza', offset: 100, limit: 100 })
    expect(calls().map((c) => c[0])).toEqual(['https://cameraReel.example.org/api/places/plaza/images?limit=100&offset=100'])
    expect(h.sent).toEqual([{ kind: 'placePhotos', request: 6, images: [{ id: 'p', url: 'https://x/p.jpg' }], total: 7 }])
  })
})
