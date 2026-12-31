import { describe, it, expect, vi, beforeEach } from 'vitest'
import { expectConsoleOutput } from '@explorer-core/test/console'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

const http = vi.hoisted(() => ({
  catalystBase: vi.fn(async () => 'https://peer.test'),
  getJson: vi.fn(async (_url: string): Promise<unknown> => undefined)
}))
const player = vi.hoisted(() => ({ current: { userId: '0xme' } as { userId: string } | null }))
vi.mock('../../bridge-scene/src/http', () => http)
const look = vi.hoisted(() => ({ current: null as { emotes: string[] } | null, edits: [] as Array<{ emotes?: string[] }> }))
vi.mock('../../bridge-scene/src/domains/avatarDraft', () => ({ currentLook: () => look.current, editLook: (change: { emotes?: string[] }) => look.edits.push(change) }))
vi.mock('../../bridge-scene/src/domains/marketplace', () => ({ resolveShopUrls: async () => new Map() }))
// The real identity hub: an account change is what it observes (another player, a sign-out), as the scene feeds it.
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer: () => player.current }))

vi.mock('~system/RestrictedActions', () => ({ triggerEmote: async () => ({}) }))

const { identity } = await import('../../bridge-scene/src/identity')
const { registerCatalog } = await import('../../bridge-scene/src/domains/catalog')
const { registerEmotes } = await import('../../bridge-scene/src/domains/emotes')

type Handler = (msg: PageToScene) => Promise<void>

function start(): { sent: SceneToPage[]; ask: (msg: PageToScene) => Promise<void> } {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Handler>()
  const ctx = { send: (m: SceneToPage) => sent.push(m), on: (kind: string, h: Handler) => handlers.set(kind, h), push: () => {} } as unknown as Ctx
  registerCatalog(ctx)
  registerEmotes(ctx)
  return { sent, ask: async (msg) => handlers.get(msg.kind)?.(msg) }
}

const query = { kind: 'catalogQuery', catalog: 'wearables', page: 0, pageSize: 16, requestId: 3 } as const

beforeEach(() => {
  vi.clearAllMocks()
  // Answers a test queued and never used go with it.
  http.getJson.mockReset()
  http.getJson.mockImplementation(async () => undefined)
  http.catalystBase.mockReset()
  http.catalystBase.mockImplementation(async () => 'https://peer.test')
  player.current = { userId: '0xme' }
  look.current = null
  look.edits.length = 0
})

describe('bridge catalog page', () => {
  it('a failed catalyst request answers a failed page, not an empty one', async () => {
    http.getJson.mockRejectedValueOnce(new Error('503'))
    const { sent, ask } = start()
    await ask(query)
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: true, requestId: 3 }])
  })

  it('a catalyst that cannot be reached answers a failed page', async () => {
    http.catalystBase.mockRejectedValueOnce(new Error('no realm'))
    const { sent, ask } = start()
    await ask(query)
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: true, requestId: 3 }])
  })

  it('with no player yet the page is failed: the inventory was never read', async () => {
    player.current = null
    const { sent, ask } = start()
    await ask(query)
    expect(http.getJson).not.toHaveBeenCalled()
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: true, requestId: 3 }])
  })

  it('a wearable says when its oldest and newest copy came, and a copy with no date says nothing', async () => {
    const HAT = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000aa:0'
    const BAG = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000bb:0'
    http.getJson.mockResolvedValueOnce({
      elements: [
        { urn: HAT, name: 'Hat', rarity: 'rare', category: 'hat', individualData: [{ tokenId: '1', transferredAt: '1700000000' }, { tokenId: '2', transferredAt: '1700086400' }] },
        { urn: BAG, name: 'Bag', rarity: 'rare', category: 'hat', individualData: [{ tokenId: '3' }] }
      ],
      totalAmount: 2
    })
    const { sent, ask } = start()
    await ask(query)
    const items = sent.flatMap((m) => (m.kind === 'catalogPage' ? m.items : []))
    expect(items.find((w) => w.urn === HAT)).toMatchObject({ firstAcquiredAt: 1700000000, lastAcquiredAt: 1700086400 })
    expect(items.find((w) => w.urn === BAG)).not.toHaveProperty('lastAcquiredAt')
  })

  it('an empty category that loaded is an empty page that did not fail', async () => {
    http.getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    const { sent, ask } = start()
    await ask(query)
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: false, requestId: 3 }])
  })
})

describe('bridge emotes list', () => {
  const OWNED = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000001:0'

  it('a failed catalyst request answers the base emotes marked as failed, and the next one reads again', async () => {
    const down = new Error('503')
    expectConsoleOutput('error', [['[emotes] read failed', down]])
    http.getJson.mockRejectedValueOnce(down).mockResolvedValueOnce({ elements: [{ urn: OWNED, name: 'Bow' }], totalAmount: 1 })
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    await ask({ kind: 'getEmotes' })
    const answers = sent.flatMap((m) => (m.kind === 'emotes' ? [{ urns: m.emotes.map((e) => e.urn), failed: m.failed }] : []))
    const base = answers[0]!.urns
    expect(base).toHaveLength(10)
    expect(answers).toEqual([{ urns: base, failed: true }, { urns: [...base, OWNED], failed: undefined }])
  })

  it('a slot cleared while the owned emotes are read is empty in the answer', async () => {
    player.current = { userId: '0xslots' }
    const wheel = (first: string): { emotes: string[] } => ({ emotes: [first, 'dance', ...Array<string>(8).fill('')] })
    look.current = wheel('wave')
    let answer = (_page: unknown): void => {}
    http.getJson.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { sent, ask } = start()
    const asked = ask({ kind: 'getEmotes' })
    await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(1))

    look.current = wheel('')
    answer({ elements: [], totalAmount: 0 })
    await asked
    const slots = sent.flatMap((m) => (m.kind === 'emotes' ? m.emotes.map((e) => e.slot) : []))
    expect(slots.filter((slot) => slot != null && slot >= 0)).toEqual([1])
  })

  it('with no player yet the base emotes are marked as failed: the owned ones were never read', async () => {
    player.current = null
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    expect(http.getJson).not.toHaveBeenCalled()
    expect(sent).toEqual([{ kind: 'emotes', emotes: expect.objectContaining({ length: 10 }), failed: true }])
  })

  const ownedOf = (sent: SceneToPage[]): Array<{ owned: string[]; failed?: boolean }> =>
    sent.flatMap((m) => (m.kind === 'emotes' ? [{ owned: m.emotes.filter((e) => e.rarity !== 'base').map((e) => e.urn), failed: m.failed }] : []))

  it('answers the list read before, and a fresh read asks again: an emote bought since shows', async () => {
    player.current = { userId: '0xfresh' }
    http.getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 }).mockResolvedValueOnce({ elements: [{ urn: OWNED, name: 'Bow', rarity: 'rare' }], totalAmount: 1 })
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    await ask({ kind: 'getEmotes' })
    expect(http.getJson).toHaveBeenCalledTimes(1)
    await ask({ kind: 'getEmotes', fresh: true })
    expect(http.getJson).toHaveBeenCalledTimes(2)
    expect(ownedOf(sent)).toEqual([{ owned: [], failed: undefined }, { owned: [], failed: undefined }, { owned: [OWNED], failed: undefined }])
  })

  it('says back the number a read was asked with', async () => {
    player.current = { userId: '0xnumbered' }
    http.getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes', fresh: true, requestId: 7 })
    await ask({ kind: 'getEmotes' })
    expect(sent.filter((m) => m.kind === 'emotes').map((m) => (m as { requestId?: number }).requestId)).toEqual([7, undefined])
  })

  it('a fresh read that fails answers the list read before, not marked as failed but as not read now', async () => {
    player.current = { userId: '0xkept' }
    const down = new Error('503')
    expectConsoleOutput('error', [['[emotes] read again failed, the list read before stands', down]])
    http.getJson.mockResolvedValueOnce({ elements: [{ urn: OWNED, name: 'Bow', rarity: 'rare' }], totalAmount: 1 }).mockRejectedValueOnce(down)
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    await ask({ kind: 'getEmotes', fresh: true })
    expect(ownedOf(sent)).toEqual([{ owned: [OWNED], failed: undefined }, { owned: [OWNED], failed: undefined }])
    expect(sent.filter((m) => m.kind === 'emotes').map((m) => (m as { stale?: true }).stale)).toEqual([undefined, true])
  })

  it('a read that answers after a newer one caches nothing and answers the newer list', async () => {
    player.current = { userId: '0xorder' }
    let older = (_page: unknown): void => {}
    http.getJson
      .mockResolvedValueOnce({ elements: [], totalAmount: 0 })
      .mockReturnValueOnce(new Promise((resolve) => (older = resolve)))
      .mockResolvedValueOnce({ elements: [{ urn: OWNED, name: 'Bow', rarity: 'rare' }], totalAmount: 1 })
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    const slow = ask({ kind: 'getEmotes', fresh: true })
    await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(2))
    await ask({ kind: 'getEmotes', fresh: true })
    older({ elements: [], totalAmount: 0 })
    await slow
    await ask({ kind: 'getEmotes' })
    expect(ownedOf(sent)).toEqual([{ owned: [], failed: undefined }, { owned: [OWNED], failed: undefined }, { owned: [OWNED], failed: undefined }, { owned: [OWNED], failed: undefined }])
  })

  it('a fresh read that fails after another read filled the list answers that list', async () => {
    player.current = { userId: '0xfilled' }
    const down = new Error('503')
    expectConsoleOutput('error', [['[emotes] read again failed, the list read before stands', down]])
    let first = (_page: unknown): void => {}
    let second = (_e: unknown): void => {}
    http.getJson.mockReturnValueOnce(new Promise((resolve) => (first = resolve))).mockReturnValueOnce(new Promise((_resolve, reject) => (second = reject)))
    const { sent, ask } = start()
    const wheel = ask({ kind: 'getEmotes' })
    await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(1))
    const opening = ask({ kind: 'getEmotes', fresh: true })
    await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(2))
    first({ elements: [{ urn: OWNED, name: 'Bow', rarity: 'rare' }], totalAmount: 1 })
    await wheel
    second(down)
    await opening
    expect(ownedOf(sent)).toEqual([{ owned: [OWNED], failed: undefined }, { owned: [OWNED], failed: undefined }])
  })

  describe('after an account change', () => {
    // Accounts of their own in each test: the scene's caches and the identity hub outlive a test.
    let n = 0
    let A = ''
    let B = ''
    beforeEach(() => {
      n += 2
      A = `0x${n.toString(16).padStart(40, '0')}`
      B = `0x${(n + 1).toString(16).padStart(40, '0')}`
    })
    const OWNED_B = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000002:0'
    const element = (urn: string) => ({ urn, name: urn, rarity: 'rare', individualData: [{ tokenId: '7' }] })
    /** As the scene feeds the hub: the player it now has. */
    const playing = (address: string | null): void => {
      player.current = address == null ? null : { userId: address }
      identity.observe(address)
    }
    const switches: Array<[string, () => void]> = [
      ['another account signed in', () => playing(B)],
      ['another account, before the scene told the hub', () => (player.current = { userId: B })],
      ['a sign-out', () => (identity.logout(), playing(null))],
      ['a sign-out and the same address back', () => (identity.logout(), playing(null), playing(A))]
    ]
    const ends: Array<[string, (release: (v: unknown) => void, fail: (e: unknown) => void) => void]> = [
      ['answers', (release) => release({ elements: [element(OWNED)], totalAmount: 1 })],
      ['fails', (_release, fail) => fail(new Error('503'))]
    ]

    it.each(switches.flatMap(([change, act]) => ends.map(([end, finish]) => [change, end, act, finish] as const)))(
      'a read asked before %s that %s afterwards sends nothing and caches nothing',
      async (_change, _end, change, end) => {
        playing(A)
        let release = (_v: unknown): void => {}
        let fail = (_e: unknown): void => {}
        http.getJson.mockReturnValueOnce(new Promise((resolve, reject) => ((release = resolve), (fail = reject))))
        const { sent, ask } = start()
        const stale = ask({ kind: 'getEmotes', fresh: true })
        await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(1))
        change()
        end(release, fail)
        await stale
        expect(sent.filter((m) => m.kind === 'emotes')).toEqual([])
        // Nothing of it was kept: the player there now reads its own.
        http.getJson.mockResolvedValueOnce({ elements: [element(OWNED_B)], totalAmount: 1 })
        if (player.current != null) {
          await ask({ kind: 'getEmotes' })
          expect(http.getJson).toHaveBeenCalledTimes(2)
          expect(ownedOf(sent)).toEqual([{ owned: [OWNED_B], failed: undefined }])
        }
      }
    )

    it("a read for the previous account that ends after the new one loaded leaves the new account's list standing", async () => {
      playing(A)
      let release = (_v: unknown): void => {}
      http.getJson
        .mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
        .mockResolvedValueOnce({ elements: [element(OWNED_B)], totalAmount: 1 })
      const { sent, ask } = start()
      const stale = ask({ kind: 'getEmotes', fresh: true })
      await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(1))
      playing(B)
      await ask({ kind: 'getEmotes' })
      release({ elements: [element(OWNED)], totalAmount: 1 })
      await stale
      await ask({ kind: 'getEmotes' })
      expect(http.getJson).toHaveBeenCalledTimes(2)
      expect(ownedOf(sent)).toEqual([{ owned: [OWNED_B], failed: undefined }, { owned: [OWNED_B], failed: undefined }])
    })

    describe('an emote put in a wheel slot', () => {
      const ownedElement = (urn: string) => ({ urn, name: urn, rarity: 'rare', individualData: [{ tokenId: '7' }] })
      const NEW_OWNED = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000003:0'
      const wheel = (): { emotes: string[] } => ({ emotes: ['wave', ...Array<string>(9).fill('')] })

      it.each(ends)('asked before an account change, with its owned read that %s afterwards, edits no look', async (_end, end) => {
        playing(A)
        look.current = wheel()
        let release = (_v: unknown): void => {}
        let fail = (_e: unknown): void => {}
        http.getJson.mockReturnValueOnce(new Promise((resolve, reject) => ((release = resolve), (fail = reject))))
        const { ask } = start()
        const equip = ask({ kind: 'equipEmote', slot: 1, urn: NEW_OWNED })
        await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(1))
        identity.logout()
        playing(B)
        end(release, fail)
        await equip
        expect(look.edits).toEqual([])
      })

      it('asked before an account change that resolves its server after it, reads and edits nothing', async () => {
        playing(A)
        look.current = wheel()
        let base = (_v: string): void => {}
        http.catalystBase.mockReturnValueOnce(new Promise((resolve) => (base = resolve)))
        const { ask } = start()
        const equip = ask({ kind: 'equipEmote', slot: 1, urn: NEW_OWNED })
        playing(B)
        base('https://peer.test')
        await equip
        expect(http.getJson).not.toHaveBeenCalled()
        expect(look.edits).toEqual([])
      })

      it("in the same session, goes in with its token", async () => {
        playing(A)
        look.current = wheel()
        http.getJson.mockResolvedValueOnce({ elements: [ownedElement(NEW_OWNED)], totalAmount: 1 })
        const { ask } = start()
        await ask({ kind: 'equipEmote', slot: 1, urn: NEW_OWNED })
        expect(look.edits).toHaveLength(1)
        expect(look.edits[0].emotes?.[1]).toBe(`${NEW_OWNED}:7`)
      })

      it('a slot cleared needs no read', async () => {
        playing(A)
        look.current = wheel()
        const { ask } = start()
        await ask({ kind: 'equipEmote', slot: 0, urn: '' })
        expect(http.getJson).not.toHaveBeenCalled()
        expect(look.edits).toHaveLength(1)
        expect(look.edits[0].emotes?.[0]).toBe('')
      })
    })

    it('a request asked before an account change that resolves its server after it reads and sends nothing', async () => {
      playing(A)
      let base = (_v: string): void => {}
      http.catalystBase.mockReturnValueOnce(new Promise((resolve) => (base = resolve)))
      const { sent, ask } = start()
      const stale = ask({ kind: 'getEmotes', fresh: true })
      identity.logout()
      playing(null)
      base('https://peer.test')
      await stale
      expect(http.getJson).not.toHaveBeenCalled()
      expect(sent.filter((m) => m.kind === 'emotes')).toEqual([])
    })
  })

  it('a fresh read with nothing read before that fails answers the base emotes marked as failed', async () => {
    player.current = { userId: '0xnothing' }
    const down = new Error('503')
    expectConsoleOutput('error', [['[emotes] read failed', down]])
    http.getJson.mockRejectedValueOnce(down)
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes', fresh: true })
    expect(ownedOf(sent)).toEqual([{ owned: [], failed: true }])
  })

  describe('the wheel in the draft', () => {
    const X = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000004:0'
    const element = (urn: string) => ({ urn, name: urn, rarity: 'rare', individualData: [{ tokenId: '9' }] })
    const slotOf = (sent: SceneToPage[], urn: string): number | undefined =>
      sent.filter((m) => m.kind === 'emotes').at(-1)!.emotes.find((e) => e.urn === urn)?.slot

    it('an emote moved to a lower slot leaves its old one, and the next read answers the new slot', async () => {
      player.current = { userId: '0xmover' }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      http.getJson.mockResolvedValue({ elements: [element(X)], totalAmount: 1 })
      const { sent, ask } = start()
      await ask({ kind: 'getEmotes' })
      await ask({ kind: 'equipEmote', slot: 1, urn: X })
      const moved = look.edits.at(-1)!.emotes!
      expect(moved[1]).toBe(`${X}:9`)
      expect(moved[5]).toBe('')
      look.current = { emotes: moved }
      await ask({ kind: 'getEmotes', fresh: true })
      expect(slotOf(sent, X)).toBe(1)
    })

    it('an emote no longer owned leaves the draft after a read that succeeds, and is never sent', async () => {
      player.current = { userId: '0xsender' }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      http.getJson.mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 }).mockResolvedValueOnce({ elements: [], totalAmount: 0 })
      const { sent, ask } = start()
      await ask({ kind: 'getEmotes' })
      expect(look.edits).toEqual([])
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toHaveLength(1)
      expect(look.edits[0].emotes).toEqual(['wave', '', '', '', '', '', '', '', '', ''])
      expect(slotOf(sent, X)).toBeUndefined()
    })

    const others = (page: number, count: number) =>
      Array.from({ length: count }, (_, i) => element(`urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000005:${page * 1000 + i}`))
    it.each([
      ['a short page before the total', '0xpartial1', () => ({ elements: [element('urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000006:0')], totalAmount: 2 })],
      ['an empty body', '0xpartial2', () => null],
      ['the page cap with rows still unread', '0xpartial3', (url: string) => ({ elements: others(Number(new URL(url).searchParams.get('pageNum')), 200), totalAmount: 5001 })]
    ])('a read short of the whole listing (%s) takes nothing out of the draft', async (_case, userId, answer) => {
      player.current = { userId }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      http.getJson.mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 })
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      http.getJson.mockImplementation(async (url: string) => answer(url))
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toEqual([])
    })

    // Pages of 200: X is item 0 of contract 4, the others contract 5.
    const page = (from: number, count: number) => others(0, from + count).slice(from)
    const byPage = (answers: Array<{ elements?: unknown[]; totalAmount?: number }>) => async (url: string) => answers[Number(new URL(url).searchParams.get('pageNum')) - 1] ?? { elements: [], totalAmount: 0 }
    it.each([
      ['a total that changes between pages', '0xshift', [{ elements: page(0, 200), totalAmount: 201 }, { elements: [], totalAmount: 200 }]],
      ['a row repeated on the next page', '0xrepeat', [{ elements: page(0, 200), totalAmount: 201 }, { elements: page(199, 1), totalAmount: 201 }]],
      ['a first page without its total', '0xnototal', [{ elements: page(0, 200) }, { elements: [], totalAmount: 200 }]]
    ])('a listing that isn\'t consistent (%s) takes nothing out of the draft', async (_case, userId, answers) => {
      player.current = { userId }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      http.getJson.mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 })
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      http.getJson.mockImplementation(byPage(answers))
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toEqual([])
    })

    it('a whole listing over several pages is evidence: X held on two pages, then gone from two pages, leaves', async () => {
      player.current = { userId: '0xpages' }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      http.getJson.mockImplementation(byPage([{ elements: page(0, 200), totalAmount: 201 }, { elements: [element(X)], totalAmount: 201 }]))
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      http.getJson.mockImplementation(byPage([{ elements: page(0, 200), totalAmount: 201 }, { elements: page(200, 1), totalAmount: 201 }]))
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits.map((e) => e.emotes?.[5])).toEqual([''])
    })

    it('a read that stops short in between keeps the last whole listing: held, short, then gone leaves', async () => {
      player.current = { userId: '0xbaseline' }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      const Y = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000006:0'
      http.getJson
        .mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 })
        .mockResolvedValueOnce({ elements: [element(Y)], totalAmount: 2 })
        .mockResolvedValueOnce({ elements: [], totalAmount: 0 })
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toEqual([])
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits.map((e) => e.emotes?.[5])).toEqual([''])
    })

    it.each([
      ['another account, before the scene told the hub', (_a: string, b: string) => (identity.logout(), identity.observe(null), (player.current = { userId: b }))],
      ['the same account signing in again', (a: string) => (identity.logout(), identity.observe(null), (player.current = { userId: a }), identity.observe(a))]
    ])('what an earlier sign-in saw leave clears nothing after %s', async (_case, next) => {
      const [a, b] = _case.startsWith('another') ? ['0xsession1', '0xsession2'] : ['0xsession3', '0xsession4']
      player.current = { userId: a }
      identity.observe(a)
      look.current = { emotes: ['wave', '', '', '', '', '', '', '', '', ''] }
      http.getJson.mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 }).mockResolvedValueOnce({ elements: [], totalAmount: 0 })
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      await ask({ kind: 'getEmotes', fresh: true })
      next(a, b)
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      http.getJson.mockResolvedValueOnce({ elements: [element('urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000006:0')], totalAmount: 2 })
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toEqual([])
    })

    it('only an emote seen held and gone since leaves: base emotes, any spelling, and owned ones the node leaves out stay', async () => {
      player.current = { userId: '0xbases' }
      const mixed = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000Ab:0'
      const unlisted = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000007:0'
      look.current = { emotes: ['raiseHand', 'robot', 'urn:decentraland:off-chain:base-emotes:disco', `${mixed}:9`, `${unlisted}:3`, '', '', '', '', ''] }
      http.getJson.mockResolvedValueOnce({ elements: [element(mixed)], totalAmount: 1 }).mockResolvedValueOnce({ elements: [element(mixed.toLowerCase())], totalAmount: 1 })
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toEqual([])
    })

    it('an emote sent away and listed again before the wheel is read stays', async () => {
      player.current = { userId: '0xbackagain' }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      http.getJson
        .mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 })
        .mockResolvedValueOnce({ elements: [], totalAmount: 0 })
        .mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 })
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toHaveLength(1)
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toHaveLength(1)
    })

    it('a read that fails, or answers the list read before, leaves the draft as it is', async () => {
      player.current = { userId: '0xkeeper' }
      look.current = { emotes: ['wave', '', '', '', '', `${X}:9`, '', '', '', ''] }
      const down = new Error('503')
      expectConsoleOutput('error', [['[emotes] read again failed, the list read before stands', down]])
      http.getJson.mockResolvedValueOnce({ elements: [element(X)], totalAmount: 1 }).mockRejectedValueOnce(down)
      const { ask } = start()
      await ask({ kind: 'getEmotes' })
      await ask({ kind: 'getEmotes', fresh: true })
      expect(look.edits).toEqual([])
    })
  })

  it('a player who owns no emotes gets the base ones, not marked as failed', async () => {
    player.current = { userId: '0xnone' }
    http.getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    expect(sent).toEqual([{ kind: 'emotes', emotes: expect.objectContaining({ length: 10 }) }])
  })
})
