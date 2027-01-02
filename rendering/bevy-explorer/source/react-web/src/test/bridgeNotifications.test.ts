import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

let player: { userId: string; isGuest: boolean } | null = null
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer: () => player }))
const { signed } = vi.hoisted(() => ({ signed: vi.fn() }))
vi.mock('../../bridge-scene/src/http', () => ({ serviceBase: async () => 'https://notifications.decentraland.org', signed }))

const { registerNotifications, POLL_INTERVAL_S, POLL_BACKOFF_MAX_S, POLL_LOOKBACK_MS } = await import('../../bridge-scene/src/domains/notifications')
const { identity } = await import('../../bridge-scene/src/identity')

const raw = (id: string, timestamp: string | number, read = false) => ({ id, type: 'item_sold', timestamp: String(timestamp), read, metadata: {} })
/** A time late enough that the look-back before it is still a positive `from`. */
const T = 1_800_000_000_000

function fakeCtx(): { sent: SceneToPage[]; req: (msg: PageToScene) => Promise<void>; tick: (dt: number) => Promise<void> } {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Array<(m: PageToScene) => unknown>>()
  const pushed: Array<(dt: number) => void> = []
  const ctx: Ctx = {
    send: (m) => sent.push(m),
    on: (kind, h) => handlers.set(kind, [...(handlers.get(kind) ?? []), h as (m: PageToScene) => unknown]),
    push: (s) => pushed.push(s)
  }
  registerNotifications(ctx)
  return {
    sent,
    req: async (msg) => {
      await Promise.all((handlers.get(msg.kind) ?? []).map((h) => h(msg)))
    },
    // One frame of `dt` seconds, then let the poll's promise chain settle.
    tick: async (dt) => {
      pushed.forEach((s) => s(dt))
      await new Promise((r) => setTimeout(r, 0))
    }
  }
}

const polls = (): string[] => signed.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('onlyUnread'))
const backlogs = (sent: SceneToPage[]): boolean[] => sent.flatMap((m) => (m.kind === 'notificationsNew' ? [m.backlog === true] : []))
const news = (sent: SceneToPage[]): string[][] =>
  sent.flatMap((m) => (m.kind === 'notificationsNew' ? [m.notifications.map((n) => n.id)] : []))

let random: MockInstance<typeof Math.random>
beforeEach(() => {
  // the first poll a whole interval after the list
  random = vi.spyOn(Math, 'random').mockReturnValue(0)
  signed.mockReset()
  player = { userId: '0xa', isGuest: false }
  identity.observe(null)
})
afterEach(() => {
  random.mockRestore()
})

describe('bridge notifications poll', () => {
  it('waits for the page to fetch the list, then polls every interval from the look-back before the newest timestamp', async () => {
    const h = fakeCtx()
    await h.tick(POLL_INTERVAL_S * 3)
    expect(polls()).toHaveLength(0)

    signed.mockResolvedValueOnce({ notifications: [raw('a', T - 2000), raw('b', T, true)] })
    await h.req({ kind: 'getNotifications' })
    signed.mockResolvedValue({ notifications: [] })
    await h.tick(POLL_INTERVAL_S - 1)
    expect(polls()).toHaveLength(0)
    await h.tick(1)
    expect(polls()).toEqual([`https://notifications.decentraland.org/notifications?onlyUnread=true&limit=50&from=${T - POLL_LOOKBACK_MS}`])
  })

  it('asks every 30 seconds', async () => {
    const h = fakeCtx()
    signed.mockResolvedValue({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    await h.tick(29)
    expect(polls()).toHaveLength(0)
    await h.tick(1)
    expect(polls()).toHaveLength(1)
    await h.tick(29)
    expect(polls()).toHaveLength(1)
    await h.tick(1)
    expect(polls()).toHaveLength(2)
  })

  it('starts at a random point of the interval, which reading the list again does not move', async () => {
    random.mockReturnValueOnce(0.9)
    const h = fakeCtx()
    signed.mockResolvedValue({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    await h.tick(2)
    expect(polls()).toHaveLength(0)
    await h.req({ kind: 'getNotifications' }) // the panel opens
    await h.tick(1)
    expect(polls()).toHaveLength(1)
    await h.tick(29)
    expect(polls()).toHaveLength(1)
    await h.tick(1)
    expect(polls()).toHaveLength(2)
  })

  it('starts at a random point after a failed list fetch too', async () => {
    random.mockReturnValueOnce(0.9)
    const h = fakeCtx()
    signed.mockRejectedValueOnce(new Error('HTTP 503'))
    await expect(h.req({ kind: 'getNotifications' })).rejects.toThrow('HTTP 503')
    signed.mockResolvedValue({ notifications: [] })
    await h.tick(3)
    expect(polls()).toHaveLength(1)
  })

  it('pushes unread new ones and moves the cursor to the newest', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    signed.mockResolvedValueOnce({ notifications: [raw('c', T + 5000), raw('d', T + 4000)] })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['c', 'd']])
    expect(polls()[0]).not.toContain('from=')

    signed.mockResolvedValue({ notifications: [] })
    // A scheduled page refresh can fall between two incremental polls.
    await h.tick(POLL_INTERVAL_S)
    await h.tick(POLL_INTERVAL_S)
    expect(polls()[1]).toContain(`from=${T + 5000 - POLL_LOOKBACK_MS}`)
    expect(news(h.sent)).toHaveLength(1)
  })

  it('pushes one stored after a newer one though stamped before it, and only once', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce({ notifications: [raw('newest', T)] })
    await h.req({ kind: 'getNotifications' })
    // A gift's notification carries its block's time and is stored minutes later.
    const answer = { notifications: [raw('newest', T), raw('gift', T - 4 * 60_000)] }
    signed.mockResolvedValue(answer)
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['gift']])
    await h.tick(POLL_INTERVAL_S)
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['gift']])
    expect(polls()[1]).toContain(`from=${T - POLL_LOOKBACK_MS}`)
  })

  it('catches a late sale once on the next panel-sized poll without adding requests or surfacing older history', async () => {
    const h = fakeCtx()
    const newest = raw('newest', T)
    const page = [newest, ...Array.from({ length: 49 }, (_, i) => raw(`read-${i}`, T - (30 + i) * 60_000, true))]
    signed.mockResolvedValueOnce({ notifications: page })
    await h.req({ kind: 'getNotifications' })

    // The sale is inserted after world entry. Older unread history lies outside the panel.
    const rows = [newest, raw('sale', T - 20 * 60_000), ...page.slice(1), raw('old', T - 90 * 60_000)]
    signed.mockImplementation(async (url: string) => {
      const q = new URL(url).searchParams
      const matches = rows.filter(n => (!q.has('onlyUnread') || !n.read) && Number(n.timestamp) >= Number(q.get('from')))
      return { notifications: matches.slice(0, Number(q.get('limit'))) }
    })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([])
    await h.tick(60 - POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['sale']])
    expect(backlogs(h.sent)).toEqual([false])
    expect(signed.mock.calls[2][0]).toBe(signed.mock.calls[0][0])
    await h.tick(60)
    expect(news(h.sent)).toEqual([['sale']])
    expect(signed).toHaveBeenCalledTimes(4)
  })

  it('opening the panel announces the late sale once and resets the wide poll', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce({ notifications: [raw('newest', T)] })
    await h.req({ kind: 'getNotifications' })
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.tick(60 - POLL_INTERVAL_S)
    const sale = raw('already-shown', T - 20 * 60_000)
    signed.mockResolvedValueOnce({ notifications: [sale] })
    await h.req({ kind: 'getNotifications' })
    expect(news(h.sent)).toEqual([['already-shown']])
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(2)
    signed.mockResolvedValueOnce({ notifications: [sale, raw('read-elsewhere', T - 21 * 60_000, true)] })
    await h.tick(60)
    expect(signed.mock.calls[4][0]).toBe(signed.mock.calls[0][0])
    expect(news(h.sent)).toEqual([['already-shown']])
  })

  it('counts from the panel read, even partway through a polling interval', async () => {
    const h = fakeCtx()
    signed.mockResolvedValue({ notifications: [raw('newest', T)] })
    await h.req({ kind: 'getNotifications' })
    await h.tick(POLL_INTERVAL_S - 1)
    await h.req({ kind: 'getNotifications' })
    await h.tick(1)
    await h.tick(60 - POLL_INTERVAL_S)
    expect(polls()).toHaveLength(2)
    await h.tick(POLL_INTERVAL_S)
    expect(signed.mock.calls[4][0]).toBe(signed.mock.calls[0][0])
  })

  it('does not toast history uncovered when a broadcast expires on a full page', async () => {
    const h = fakeCtx()
    identity.observe('0xa')
    const rows = Array.from({ length: 49 }, (_, i) => raw(`read-${i}`, T - i, true))
    const time = T - 25 * 60_000
    signed.mockResolvedValueOnce({ notifications: [...rows, raw('b', time)] })
    await h.req({ kind: 'getNotifications' })
    // Ties are ordered by descending id. The original page ended at b.
    signed.mockResolvedValue({ notifications: [...rows.slice(2), raw('c', time), raw('b', time), raw('a', time)] })
    await h.tick(60)
    expect(news(h.sent)).toEqual([['c']])
    await h.req({ kind: 'getNotifications' })
    expect(news(h.sent)).toEqual([['c']])
    identity.observe('0xb')
    signed.mockResolvedValueOnce({ notifications: [raw('newest', T)] })
    await h.req({ kind: 'getNotifications' })
    signed.mockResolvedValueOnce({ notifications: [raw('a', time)] })
    await h.tick(60)
    expect(news(h.sent)).toEqual([['c'], ['a']])
  })

  it('retries a failed page on the backed-off poll and drops the reply after an account switch', async () => {
    const h = fakeCtx()
    identity.observe('0xa')
    signed.mockResolvedValueOnce({ notifications: [raw('newest', T)] })
    await h.req({ kind: 'getNotifications' })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      signed.mockRejectedValueOnce(new Error('HTTP 503'))
      await h.tick(60)
      expect(signed.mock.calls[1][0]).toBe(signed.mock.calls[0][0])
      let resolvePage!: (v: unknown) => void
      signed.mockReturnValueOnce(new Promise(r => { resolvePage = r }))
      await h.tick(POLL_INTERVAL_S * 2)
      expect(signed.mock.calls[2][0]).toBe(signed.mock.calls[0][0])
      identity.observe('0xb')
      signed.mockResolvedValueOnce({ notifications: [raw('other', T)] })
      await h.req({ kind: 'getNotifications' })
      resolvePage({ notifications: [raw('a-only', T - 20 * 60_000)] })
      await h.tick(0)
      signed.mockResolvedValueOnce({ notifications: [] })
      await h.tick(POLL_INTERVAL_S)
      expect(polls()).toHaveLength(1)
      expect(news(h.sent)).toEqual([])
    } finally {
      errors.mockRestore()
    }
  })

  it('pushes, once, what a later read of the list brings before the poll does', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce({ notifications: [raw('a', T)] })
    await h.req({ kind: 'getNotifications' })
    expect(news(h.sent)).toEqual([])
    const answer = { notifications: [raw('reward', T + 2000), raw('read elsewhere', T + 1000, true), raw('a', T)] }
    signed.mockResolvedValue(answer)
    h.sent.length = 0
    await h.req({ kind: 'getNotifications' }) // the panel opens
    expect(h.sent.map((m) => m.kind)).toEqual(['notificationsNew', 'notifications'])
    expect(news(h.sent)).toEqual([['reward']])
    await h.req({ kind: 'getNotifications' })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['reward']])
  })

  it('an account switch forgets what the previous account was sent', async () => {
    const h = fakeCtx()
    identity.observe('0xa')
    signed.mockResolvedValueOnce({ notifications: [raw('n', T)] })
    await h.req({ kind: 'getNotifications' })
    identity.observe('0xb')
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    signed.mockResolvedValueOnce({ notifications: [raw('n', T)] })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['n']])
  })

  it('polls for a guest, as unity-explorer does: a guest account has notifications', async () => {
    const h = fakeCtx()
    signed.mockResolvedValue({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    player = { userId: '0xg', isGuest: true }
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(1)
  })

  it('does not poll after logout', async () => {
    const h = fakeCtx()
    signed.mockResolvedValue({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    player = null
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(0)
  })

  it('backs off on failures up to the cap, and resets on success', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    signed.mockRejectedValue(new Error('HTTP 503'))
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(1)
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(1) // now waiting 2× the interval, which is the cap
    await h.tick(POLL_BACKOFF_MAX_S - POLL_INTERVAL_S)
    expect(polls()).toHaveLength(2)
    await h.tick(POLL_BACKOFF_MAX_S - 1)
    expect(polls()).toHaveLength(2)
    await h.tick(1)
    expect(polls()).toHaveLength(3)
    // A success puts it back on the normal interval.
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.tick(POLL_BACKOFF_MAX_S)
    expect(polls()).toHaveLength(4)
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(5)
    errors.mockRestore()
  })

  it('drops a poll answer that was in flight across an account switch, even with no cursor', async () => {
    const h = fakeCtx()
    identity.observe('0xa')
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    let answerA!: (v: unknown) => void
    signed.mockReturnValueOnce(new Promise((r) => (answerA = r)))
    await h.tick(POLL_INTERVAL_S) // A's poll is now out
    identity.observe('0xb')
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.req({ kind: 'getNotifications' }) // B is armed again, cursor still empty
    answerA({ notifications: [raw('a-only', '9000')] })
    await h.tick(0)
    expect(news(h.sent)).toEqual([])
  })

  it('an account switch resets the backoff, so the next account polls on the normal interval', async () => {
    const h = fakeCtx()
    identity.observe('0xa')
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    signed.mockRejectedValue(new Error('HTTP 503'))
    await h.tick(POLL_INTERVAL_S)
    await h.tick(POLL_INTERVAL_S * 2) // waiting 60 s now
    const before = polls().length
    identity.observe('0xb')
    signed.mockResolvedValue({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(before + 1)
    errors.mockRestore()
  })

  it('polls anyway, with no cursor, when the first list fetch fails', async () => {
    const h = fakeCtx()
    signed.mockRejectedValueOnce(new Error('HTTP 503'))
    await expect(h.req({ kind: 'getNotifications' })).rejects.toThrow('HTTP 503')
    signed.mockResolvedValueOnce({ notifications: [raw('n', '7000')] })
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toEqual(['https://notifications.decentraland.org/notifications?onlyUnread=true&limit=50'])
    expect(news(h.sent)).toEqual([['n']])
  })

  it('keeps all 50 unread rows in the backlog when the entry list failed', async () => {
    const h = fakeCtx()
    signed.mockRejectedValueOnce(new Error('HTTP 503'))
    await expect(h.req({ kind: 'getNotifications' })).rejects.toThrow('HTTP 503')
    const rows = Array.from({ length: 50 }, (_, i) => raw(`unread-${i}`, T - i))
    signed.mockResolvedValueOnce({ notifications: rows })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([rows.map(n => n.id)])
    expect(backlogs(h.sent)).toEqual([true])
  })

  it('keeps the ordinary unread window even when a full page of newer notices is read', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce({ notifications: Array.from({ length: 50 }, (_, i) => raw(`read-${i}`, T - i, true)) })
    await h.req({ kind: 'getNotifications' })
    signed.mockResolvedValueOnce({ notifications: [raw('sale', T - 60_000)] })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['sale']])
  })

  it('marks as a backlog the first poll after a failed list fetch, and no poll after it', async () => {
    const h = fakeCtx()
    signed.mockRejectedValueOnce(new Error('HTTP 503'))
    await expect(h.req({ kind: 'getNotifications' })).rejects.toThrow('HTTP 503')
    signed.mockResolvedValueOnce({ notifications: [raw('old', T)] })
    await h.tick(POLL_INTERVAL_S)
    signed.mockResolvedValueOnce({ notifications: [raw('new', T + 1000), raw('old', T)] })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['old'], ['new']])
    expect(backlogs(h.sent)).toEqual([true, false])
  })

  it('a poll after the list loaded is no backlog, whether the list was empty or not', async () => {
    const h = fakeCtx()
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    signed.mockResolvedValueOnce({ notifications: [raw('n', T)] })
    await h.tick(POLL_INTERVAL_S)
    expect(backlogs(h.sent)).toEqual([false])
  })

  it('an empty first poll after a failed list fetch is the baseline: what comes next is no backlog', async () => {
    const h = fakeCtx()
    signed.mockRejectedValueOnce(new Error('HTTP 503'))
    await expect(h.req({ kind: 'getNotifications' })).rejects.toThrow('HTTP 503')
    signed.mockResolvedValueOnce({ notifications: [] })
    await h.tick(POLL_INTERVAL_S)
    signed.mockResolvedValueOnce({ notifications: [raw('n', T)] })
    await h.tick(POLL_INTERVAL_S)
    expect(news(h.sent)).toEqual([['n']])
    expect(backlogs(h.sent)).toEqual([false])
  })

  it('an account switch stops the poll until the new account fetches its list', async () => {
    const h = fakeCtx()
    identity.observe('0xa')
    signed.mockResolvedValue({ notifications: [] })
    await h.req({ kind: 'getNotifications' })
    identity.observe('0xb')
    await h.tick(POLL_INTERVAL_S)
    expect(polls()).toHaveLength(0)
  })
})
