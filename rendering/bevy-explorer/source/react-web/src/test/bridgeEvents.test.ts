import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

const { signed } = vi.hoisted(() => ({ signed: vi.fn() }))
vi.mock('../../bridge-scene/src/http', () => ({ serviceBase: async (name: string) => `https://${name}.example.org`, signed }))

const { registerEvents } = await import('../../bridge-scene/src/domains/events')

function fakeCtx(): { sent: SceneToPage[]; req: (msg: PageToScene) => Promise<void> } {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Array<(m: PageToScene) => unknown>>()
  const ctx: Ctx = {
    send: (m) => sent.push(m),
    on: (kind, h) => handlers.set(kind, [...(handlers.get(kind) ?? []), h as (m: PageToScene) => unknown]),
    push: () => {}
  }
  registerEvents(ctx)
  return {
    sent,
    req: async (msg) => {
      await Promise.all((handlers.get(msg.kind) ?? []).map((h) => h(msg)))
    }
  }
}

beforeEach(() => {
  signed.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('bridge events', () => {
  it('reads up to a date with who is there now, and fills what the service leaves out', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce([{ id: 'a', name: 'Show', attending: true, live: true, connected_addresses: ['0x1'] }, { id: 'b' }])
    await h.req({ kind: 'getEvents', request: 7, to: '2026-09-12T21:59:59Z' })
    expect(signed).toHaveBeenCalledWith('https://events.example.org/api/events?to=2026-09-12T21%3A59%3A59Z&with_connected_users=true')
    expect(h.sent).toHaveLength(1)
    const answer = h.sent[0]
    if (answer.kind !== 'events') throw new Error('expected an events answer')
    expect(answer.request).toBe(7)
    expect(answer.events[0]).toMatchObject({ id: 'a', name: 'Show', attending: true, live: true, connected_addresses: ['0x1'] })
    expect(answer.events[1]).toMatchObject({ id: 'b', name: '', attending: false, live: false, connected_addresses: [], recurrent_dates: [], place_id: null })
  })

  describe('a repeating event whose next ten dates end inside the range', () => {
    const to = '2026-10-03T21:59:59Z'
    const daily = (count: number): string[] => Array.from({ length: count }, (_, i) => new Date(Date.UTC(2026, 8, 8 + i, 18)).toISOString())
    const every = (offset: number): string => `https://events.example.org/api/events?recurrent=true&with_recurrent_dates=true&limit=25&offset=${offset}&to=2026-10-03T21%3A59%3A59Z`
    const answered = (h: ReturnType<typeof fakeCtx>): Array<[string, number]> => {
      const answer = h.sent[0]
      if (answer.kind !== 'events' || answer.failed) throw new Error('expected an events answer')
      return answer.events.map((e) => [e.id, e.recurrent_dates.length])
    }

    it('comes with each of its dates before the end of the range', async () => {
      const h = fakeCtx()
      signed.mockResolvedValueOnce([{ id: 'daily', recurrent: true, recurrent_dates: daily(10), connected_addresses: ['0x1'] }, { id: 'weekly', recurrent: true, recurrent_dates: ['2026-09-09T10:00:00Z', '2026-09-16T10:00:00Z'] }])
      signed.mockResolvedValueOnce([{ id: 'weekly', recurrent: true, recurrent_dates: ['2026-09-09T10:00:00Z'] }, { id: 'daily', recurrent: true, recurrent_dates: daily(200) }])
      await h.req({ kind: 'getEvents', request: 1, to })
      expect(signed.mock.calls.map((c) => c[0])).toEqual([`https://events.example.org/api/events?to=2026-10-03T21%3A59%3A59Z&with_connected_users=true`, every(0)])
      expect(answered(h)).toEqual([['daily', 26], ['weekly', 2]])
      const answer = h.sent[0]
      expect(answer.kind === 'events' && answer.events[0].connected_addresses).toEqual(['0x1'])
    })

    it('is looked for a page at a time, until it is found', async () => {
      const h = fakeCtx()
      const weekly = Array.from({ length: 60 }, (_, i) => ({ id: `w${i}`, recurrent: true, recurrent_dates: ['2026-09-09T10:00:00Z'] }))
      const listed = (dates: string[]): object[] => [...weekly.slice(0, 30), { id: 'daily', recurrent: true, recurrent_dates: dates }, ...weekly.slice(30)]
      signed.mockResolvedValueOnce(listed(daily(10)))
      signed.mockImplementation(async (url: string) => {
        const offset = Number(new URL(url).searchParams.get('offset'))
        return listed(daily(200)).slice(offset, offset + 25)
      })
      await h.req({ kind: 'getEvents', request: 1, to })
      expect(signed.mock.calls.slice(1).map((c) => c[0])).toEqual([every(0), every(25)])
      expect(answered(h).find(([id]) => id === 'daily')).toEqual(['daily', 26])
    })

    it('keeps its ten dates when the service lists it no more', async () => {
      const h = fakeCtx()
      signed.mockResolvedValueOnce([{ id: 'daily', recurrent: true, recurrent_dates: daily(10) }])
      signed.mockResolvedValue([])
      await h.req({ kind: 'getEvents', request: 1, to })
      expect(signed).toHaveBeenCalledTimes(2)
      expect(answered(h)).toEqual([['daily', 10]])
    })

    it('fails the read when its dates cannot be read, so no day looks empty', async () => {
      const h = fakeCtx()
      signed.mockResolvedValueOnce([{ id: 'daily', recurrent: true, recurrent_dates: daily(10) }])
      signed.mockRejectedValueOnce(new Error('HTTP 503'))
      await h.req({ kind: 'getEvents', request: 1, to })
      expect(h.sent).toEqual([{ kind: 'events', request: 1, events: [], failed: true }])
    })

    it('is not asked for when the ten reach the end, the series has fewer, or the read has no end', async () => {
      const h = fakeCtx()
      signed.mockResolvedValue([{ id: 'daily', recurrent: true, recurrent_dates: daily(10) }, { id: 'short', recurrent: true, recurrent_dates: daily(3) }])
      await h.req({ kind: 'getEvents', request: 1, to: '2026-09-17T18:00:00Z' })
      await h.req({ kind: 'getEvents', request: 2, list: 'live' })
      expect(signed).toHaveBeenCalledTimes(2)
    })
  })

  it('reads the highlighted and the live lists', async () => {
    const h = fakeCtx()
    signed.mockResolvedValue([])
    await h.req({ kind: 'getEvents', request: 1, list: 'highlight', limit: 10, offset: 0 })
    await h.req({ kind: 'getEvents', request: 2, list: 'live' })
    expect(signed.mock.calls.map((c) => c[0])).toEqual([
      'https://events.example.org/api/events?limit=10&offset=0&list=highlight&with_connected_users=true',
      'https://events.example.org/api/events?list=live&with_connected_users=true'
    ])
  })

  it('reads the events held at parcels, and keeps where each is held', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce([{ id: 'a', x: 1, y: 2, coordinates: [3, 4] }, { id: 'b', coordinates: 'bad' }])
    await h.req({ kind: 'getEvents', request: 9, list: 'live', positions: [{ x: 1, y: 2 }, { x: -3, y: 0 }] })
    expect(signed).toHaveBeenCalledWith('https://events.example.org/api/events?list=live&positions[]=1,2&positions[]=-3,0&with_connected_users=true')
    const answer = h.sent[0]
    if (answer.kind !== 'events') throw new Error('expected an events answer')
    expect(answer.events.map((e) => e.coordinates)).toEqual([[3, 4], null])
  })

  it('answers a failed read, and one with no list, as failed', async () => {
    const h = fakeCtx()
    signed.mockRejectedValueOnce(new Error('HTTP 503'))
    await h.req({ kind: 'getEvents', request: 3, list: 'live' })
    signed.mockResolvedValueOnce({ ok: false })
    await h.req({ kind: 'getEvents', request: 4, list: 'live' })
    expect(h.sent).toEqual([
      { kind: 'events', request: 3, events: [], failed: true },
      { kind: 'events', request: 4, events: [], failed: true }
    ])
  })

  it('sets the reminder with a POST and clears it with a DELETE, and reports a refusal', async () => {
    const h = fakeCtx()
    signed.mockResolvedValue({ ok: true })
    await h.req({ kind: 'setEventAttending', eventId: 'a b', attending: true })
    await h.req({ kind: 'setEventAttending', eventId: 'a b', attending: false })
    expect(signed.mock.calls).toEqual([
      ['https://events.example.org/api/events/a%20b/attendees', 'POST'],
      ['https://events.example.org/api/events/a%20b/attendees', 'DELETE']
    ])
    signed.mockRejectedValueOnce(new Error('HTTP 404'))
    await h.req({ kind: 'setEventAttending', eventId: 'a b', attending: true })
    expect(h.sent.at(-1)).toEqual({ kind: 'eventAttending', eventId: 'a b', attending: true, failed: true })
  })

  it('reads the places by id, and asks nothing for none', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce([{ id: 'p1', title: 'Plaza', base_position: '0,0' }])
    await h.req({ kind: 'getEventPlaces', request: 5, placeIds: ['p1'] })
    expect(signed).toHaveBeenCalledWith('https://places.example.org/api/destinations', 'POST', ['p1'])
    expect(h.sent[0]).toEqual({ kind: 'eventPlaces', request: 5, places: [{ id: 'p1', title: 'Plaza', world_name: null, base_position: '0,0' }] })
    await h.req({ kind: 'getEventPlaces', request: 6, placeIds: [] })
    expect(signed).toHaveBeenCalledTimes(1)
    expect(h.sent[1]).toEqual({ kind: 'eventPlaces', request: 6, places: [] })
  })

  it('reads the places 100 ids at a time, and skips a page answered with no body', async () => {
    const h = fakeCtx()
    const ids = Array.from({ length: 150 }, (_, i) => `p${i}`)
    signed.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ id: 'p120', title: 'Hall', world_name: 'hall.dcl.eth' }])
    await h.req({ kind: 'getEventPlaces', request: 8, placeIds: ids })
    expect(signed.mock.calls.map((c) => (c[2] as string[]).length)).toEqual([100, 50])
    expect(h.sent[0]).toEqual({ kind: 'eventPlaces', request: 8, places: [{ id: 'p120', title: 'Hall', world_name: 'hall.dcl.eth', base_position: null }] })
  })
})
