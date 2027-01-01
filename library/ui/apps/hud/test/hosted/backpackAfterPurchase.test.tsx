import { act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Emote, SceneToPage, Wearable } from '@explorer-core/engine/protocol'
import { SHOP_EVENT, SHOP_PROTOCOL } from '@explorer-core/features/shop/shopEvent'
import { BOUGHT_FOR_MS } from '../../features/backpack/boughtRefresh'
import { enterAsGuest, renderSession, type Harness } from '../harness'

vi.mock('@explorer-core/lib/shell', async (importOriginal) => ({
  ...await importOriginal<typeof import('@explorer-core/lib/shell')>(),
  inShell: true,
  shellRequest: vi.fn(async () => null)
}))

// What a purchase in this page brings to the Backpack: the Backpack reads again, quietly and only while it is open,
// until it shows what was bought. And every opening reads the owned emotes again.
const ME = `0x${'a1'.repeat(20)}`
const OTHER = `0x${'b2'.repeat(20)}`
const HAT = `0x${'c3'.repeat(20)}`
const BOW = `0x${'d4'.repeat(20)}`
const QUERY = { page: 0, pageSize: 16 }

const wearable = (urn: string): Wearable => ({ urn, name: urn, rarity: 'rare', category: 'hat', equipped: false })
const emote = (urn: string): Emote => ({ urn, name: urn, rarity: 'rare' })
const page = (h: Harness, urns: string[], failed = false): void =>
  act(() => h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: urns.map(wearable), total: urns.length, failed, requestId: h.driver.last('catalogQuery')!.requestId! } as SceneToPage))
/** The emotes' answer, saying back the number of the last read, as the bridge does. */
const emotes = (h: Harness, urns: string[]): void => act(() => h.driver.emit({ kind: 'emotes', emotes: urns.map(emote), requestId: h.driver.last('getEmotes')?.requestId }))
/** Answers a quiet read whole, as the bridge does: its page and its emotes (the session reads one at a time). */
const answered = (h: Harness, urns: string[] = []): void => {
  page(h, urns)
  emotes(h, [])
}

function bought(operation: string, items: Array<{ contract: string; itemId: string; quantity?: number }>, over: Record<string, unknown> = {}): void {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      source: window.parent,
      origin: location.origin,
      data: { type: SHOP_EVENT, v: SHOP_PROTOCOL, operation, buyer: ME, state: 'succeeded', items: items.map((i) => ({ quantity: 1, ...i })), ...over }
    }))
  })
}

async function signedIn(): Promise<Harness> {
  const h = renderSession()
  await enterAsGuest(h)
  act(() => h.driver.emit({ kind: 'profile', profile: { address: ME, name: 'Me', hasClaimedName: false, isGuest: true } }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  return h
}

/** Opens the Backpack with its look, its first page and its emotes answered. */
function open(h: Harness, shown: string[] = []): void {
  act(() => h.session().backpack.toggle())
  h.driver.emit({ kind: 'wearables', equipped: [] })
  act(() => h.session().backpack.query(QUERY))
  page(h, shown)
  emotes(h, [])
}

const reads = (h: Harness) => ({ pages: h.driver.sentOf('catalogQuery').length, emotes: h.driver.sentOf('getEmotes').length })
const wait = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

afterEach(() => {
  vi.useRealTimers()
})

const hatShown = { contract: HAT, itemId: '7', urn: `urn:decentraland:amoy:collections-v2:${HAT}:7`, name: 'Top Hat', category: 'hat', rarity: 'rare' }
const bowShown = { contract: BOW, itemId: '0', urn: `urn:decentraland:amoy:collections-v2:${BOW}:0`, name: 'Bow', category: 'emote', rarity: 'epic' }
/** Lets an answer settle, so that the next read is planned. */
const settle = async (): Promise<void> => {
  await act(async () => {})
}
/** For `ms`, answers each read of a kind as it comes and says when each came, in ms after the start. */
async function readTimes(h: Harness, ms: number, kind: 'pages' | 'emotes', answer: () => void): Promise<number[]> {
  const start = Date.now()
  const times: number[] = []
  let seen = reads(h)[kind]
  for (let t = 0; t < ms; t += 500) {
    wait(500)
    if (reads(h)[kind] === seen) continue
    seen = reads(h)[kind]
    times.push(Date.now() - start)
    answer()
    await settle()
  }
  return times
}
const seconds = (...s: number[]): number[] => s.map((x) => x * 1_000)

describe('the Backpack after a purchase in this page', () => {
  it('reads the kind bought again 1 s after the purchase, every 1 s to 10 s, every 3 s to 30 s, every 10 s to two minutes, then every 30 s, quietly', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(999)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
    wait(1)
    expect(reads(h)).toEqual({ pages: 1, emotes: 0 })
    // Quietly: the page shown stays, with no loading state, until the new one comes.
    expect(h.session().backpack.loading).toBe(false)
    expect(h.driver.last('catalogQuery')).toMatchObject({ catalog: 'wearables', ...QUERY })
    page(h, [])
    await settle()
    const times = await readTimes(h, 159_000, 'pages', () => page(h, []))
    expect([1_000, ...times.map((t) => t + 1_000)]).toEqual(seconds(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13, 16, 19, 22, 25, 28, 31, 41, 51, 61, 71, 81, 91, 101, 111, 121, 151))
    // Only the kind bought: a wearable's purchase reads no emotes.
    expect(reads(h).emotes).toBe(0)
  })

  it('stops once it shows what was bought, with its token', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    page(h, [`urn:decentraland:amoy:collections-v2:${HAT}:7:105312291668557186697918027683670432318895095400549111254310977543`])
    await settle()
    wait(10 * 60_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 0 })
  })

  it('reads both kinds for a purchase that says nothing of its item', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    expect(h.driver.last('getEmotes')).toEqual({ kind: 'getEmotes', fresh: true, requestId: expect.any(Number) })
  })

  it('keeps one loop for each kind, however many purchases', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    const CAP = `0x${'e6'.repeat(20)}`
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    bought('op-2', [{ contract: CAP, itemId: '1' }], { shown: [{ ...hatShown, contract: CAP, itemId: '1', urn: `urn:decentraland:amoy:collections-v2:${CAP}:1`, name: 'Cap' }] })
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 0 })
    page(h, [])
    await settle()
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 0 })
  })

  it('asks the next read only once the last one answered; one unanswered for 30 s failed', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    expect(reads(h).pages).toBe(1)
    wait(29_999)
    expect(reads(h).pages).toBe(1)
    // Out of time at 31 s: a failure, so the next slower step than the 3 s of then, 10 s.
    wait(1)
    await settle()
    wait(9_999)
    expect(reads(h).pages).toBe(1)
    wait(1)
    expect(reads(h).pages).toBe(2)
  })

  it('keeps a kind on its slower step when a purchase of the other kind starts the loops again', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    page(h, [], true)
    await settle()
    // An emote bought 2 s after the hat: the wearables stay on their 3 s step, counted from the failed answer at 1 s.
    wait(1_000)
    bought('op-2', [{ contract: BOW, itemId: '0' }], { shown: [bowShown] })
    wait(1_999)
    expect(reads(h).pages).toBe(1)
    wait(1)
    expect(reads(h).pages).toBe(2)
    expect(reads(h).emotes).toBe(1)
  })

  it("leaves another account's purchase reads untouched by a read asked for the account before", async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: BOW, itemId: '0' }], { shown: [bowShown] })
    wait(1_000)
    expect(reads(h).emotes).toBe(1)
    // Another account signs in while that read is unanswered; its failure, when it comes, is not this account's.
    act(() => h.driver.emit({ kind: 'profile', profile: { address: OTHER, name: 'Other', hasClaimedName: false, isGuest: true } }))
    emotes(h, [])
    await settle()
    const before = reads(h).emotes
    bought('op-2', [{ contract: BOW, itemId: '0' }], { shown: [bowShown], buyer: OTHER })
    wait(999)
    expect(reads(h).emotes).toBe(before)
    wait(1)
    expect(reads(h).emotes).toBe(before + 1)
  })

  it('takes the answer of a read under way when a purchase of the other kind starts the loops again, and waits its step from it', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    expect(reads(h).pages).toBe(1)
    // The emote bought while that read is still unanswered.
    bought('op-2', [{ contract: BOW, itemId: '0' }], { shown: [bowShown] })
    wait(900)
    page(h, [], true)
    await settle()
    // Failed at 1.9 s: the next wearables read 3 s after it, at 4.9 s, and none before.
    wait(2_999)
    expect(reads(h).pages).toBe(1)
    wait(1)
    expect(reads(h).pages).toBe(2)
  })

  it('starts a new purchase of the same kind on its own 1 s steps, the slower step after a failure forgotten', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    const CAP = `0x${'e6'.repeat(20)}`
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    page(h, [], true)
    await settle()
    // Another wearable bought 1 s after that failure: 1 s from its purchase, not the 3 s step.
    bought('op-2', [{ contract: CAP, itemId: '1' }], { shown: [{ ...hatShown, contract: CAP, itemId: '1', urn: `urn:decentraland:amoy:collections-v2:${CAP}:1`, name: 'Cap' }] })
    wait(999)
    expect(reads(h).pages).toBe(1)
    wait(1)
    expect(reads(h).pages).toBe(2)
    // Still failing: the first failure slows it again.
    page(h, [], true)
    await settle()
    wait(2_999)
    expect(reads(h).pages).toBe(2)
    wait(1)
    expect(reads(h).pages).toBe(3)
  })

  it('gives a new purchase of the same kind a whole first step from its purchase, not from the last answer', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    page(h, [], true)
    await settle()
    wait(1_500)
    // Bought again at 2.5 s: its first read at 3.5 s.
    bought('op-2', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(999)
    expect(reads(h).pages).toBe(1)
    wait(1)
    expect(reads(h).pages).toBe(2)
  })

  it("keeps a new purchase of the same kind on its own steps when an older read under way then fails, with no overlap", async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    page(h, [], true)
    await settle()
    wait(3_000)
    expect(reads(h).pages).toBe(2)
    page(h, [], true)
    await settle()
    wait(10_000)
    // The third read, at 14 s, is under way when the hat is bought again; it fails 100 ms later.
    expect(reads(h).pages).toBe(3)
    bought('op-2', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(100)
    expect(reads(h).pages).toBe(3)
    page(h, [], true)
    await settle()
    // That old failure slows nothing: the new purchase's 1 s step, after the old answer.
    wait(999)
    expect(reads(h).pages).toBe(3)
    wait(1)
    expect(reads(h).pages).toBe(4)
  })

  it("a read of one kind that never answers doesn't hold the other kind's reads", async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    bought('op-2', [{ contract: BOW, itemId: '0' }], { shown: [bowShown] })
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    // The wearables read never answers; the emotes go on every second.
    emotes(h, [])
    await settle()
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 2 })
    emotes(h, [])
    await settle()
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 3 })
  })

  it('moves to the next slower step for good after each read that failed', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    page(h, [], true)
    await settle()
    // 3 s, not 1.
    wait(2_999)
    expect(reads(h).pages).toBe(1)
    wait(1)
    expect(reads(h).pages).toBe(2)
    page(h, [], true)
    await settle()
    // 10 s, not 1.
    wait(9_999)
    expect(reads(h).pages).toBe(2)
    wait(1)
    expect(reads(h).pages).toBe(3)
    // An answer keeps it there: 10 s again, though 14 s after the purchase the step would be 3 s.
    page(h, [])
    await settle()
    wait(9_999)
    expect(reads(h).pages).toBe(3)
    wait(1)
    expect(reads(h).pages).toBe(4)
  })

  it('an emote bought: only the emotes are read again, and it shows once they hold it', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: BOW, itemId: '0' }], { shown: [bowShown] })
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 0, emotes: 1 })
    emotes(h, [`urn:decentraland:matic:collections-v2:${BOW}:0`])
    await settle()
    expect(h.session().emotes.list.map((e) => e.urn)).toEqual([`urn:decentraland:matic:collections-v2:${BOW}:0`])
    wait(10 * 60_000)
    expect(reads(h)).toEqual({ pages: 0, emotes: 1 })
  })

  it('reads nothing while the Backpack is closed; opened, it reads once and goes on on the step of the time since the purchase', async () => {
    const h = await signedIn()
    open(h)
    act(() => h.session().backpack.toggle())
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    wait(5 * 60_000)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
    act(() => h.session().backpack.toggle())
    // The opening reads the owned emotes again (and the Backpack's page asks its own page as it shows).
    expect(reads(h)).toEqual({ pages: 0, emotes: 1 })
    act(() => h.session().backpack.query(QUERY))
    answered(h)
    // Five minutes after the purchase: every 30 s.
    wait(29_999)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    wait(1)
    expect(reads(h)).toEqual({ pages: 2, emotes: 2 })
    answered(h)
    await settle()
    // Closed again: the next read never comes.
    act(() => h.session().backpack.toggle())
    wait(60_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 2 })
  })

  it('keeps one loop for each kind of a cart, until each item shows', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    bought('op-2', [{ contract: BOW, itemId: '0' }], { shown: [bowShown] })
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    page(h, [`urn:decentraland:matic:collections-v2:${HAT}:7`])
    emotes(h, [])
    await settle()
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 2 })
    emotes(h, [`urn:decentraland:matic:collections-v2:${BOW}:0`])
    await settle()
    wait(10 * 60_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 2 })
  })

  it('a cart part heard again after a reload, bought over ten minutes ago, reads nothing', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    const boughtAt = Date.now() - 11 * 60_000
    bought('op-old', [{ contract: HAT, itemId: '7' }], { cartReceipt: { buyer: ME, operation: 'op-old', items: [], boughtAt, acked: true, auto: false } })
    wait(60_000)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
  })

  it('what an earlier purchase still awaited, ten minutes on, goes before a new purchase of the same item counts', async () => {
    const h = await signedIn()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    // sent away meanwhile, and bought again over ten minutes later
    wait(11 * 60_000)
    bought('op-2', [{ contract: HAT, itemId: '7' }])
    h.driver.clearSent()
    act(() => h.session().backpack.toggle())
    h.driver.emit({ kind: 'wearables', equipped: [] })
    act(() => h.session().backpack.query(QUERY))
    act(() => h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [{ ...wearable(`urn:decentraland:matic:collections-v2:${HAT}:7`), amount: 1 }], total: 1, failed: false, requestId: h.driver.last('catalogQuery')!.requestId! } as SceneToPage))
    emotes(h, [])
    wait(10 * 60_000)
    expect(reads(h).pages).toBe(1)
  })

  describe('bought while the Backpack is closed, its count then unknown', () => {
    const hat = `urn:decentraland:matic:collections-v2:${HAT}:7`
    const copies = (h: Harness, amount: number): void =>
      (act(() => h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [{ ...wearable(hat), amount }], total: 1, failed: false, requestId: h.driver.last('catalogQuery')!.requestId! } as SceneToPage)), emotes(h, []))
    const openOn = (h: Harness, amount: number): void => {
      act(() => h.session().backpack.toggle())
      h.driver.emit({ kind: 'wearables', equipped: [] })
      act(() => h.session().backpack.query(QUERY))
      copies(h, amount)
      emotes(h, [])
    }

    it.each([
      ['two copies in one purchase', [[{ contract: HAT, itemId: '7', quantity: 2 }]]],
      ['one copy in each of two purchases', [[{ contract: HAT, itemId: '7' }], [{ contract: HAT, itemId: '7' }]]]
    ])('%s: reads until the Backpack holds at least as many as were bought', async (_name, purchases) => {
      const h = await signedIn()
      purchases.forEach((items, i) => bought(`op-${i}`, items))
      h.driver.clearSent()
      openOn(h, 1)
      wait(1_000)
      expect(reads(h).pages).toBe(2)
      copies(h, 1)
      await settle()
      wait(1_000)
      expect(reads(h).pages).toBe(3)
      copies(h, 2)
      await settle()
      wait(10 * 60_000)
      expect(reads(h).pages).toBe(3)
    })

    it('a purchase heard twice counts once', async () => {
      const h = await signedIn()
      bought('op-1', [{ contract: HAT, itemId: '7' }])
      bought('op-1', [{ contract: HAT, itemId: '7' }], { next: 'backpack' })
      h.driver.clearSent()
      openOn(h, 1)
      wait(10 * 60_000)
      expect(reads(h).pages).toBe(1)
    })
  })

  it('for another copy of an item it shows, reads until the count holds the copy bought', async () => {
    const h = await signedIn()
    const hat = `urn:decentraland:matic:collections-v2:${HAT}:7`
    const copies = (amount: number): void =>
      (act(() => h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [{ ...wearable(hat), amount }], total: 1, failed: false, requestId: h.driver.last('catalogQuery')!.requestId! } as SceneToPage)), emotes(h, []))
    act(() => h.session().backpack.toggle())
    h.driver.emit({ kind: 'wearables', equipped: [] })
    act(() => h.session().backpack.query(QUERY))
    copies(1)
    emotes(h, [])
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    wait(1_000)
    // not in the index yet: the one copy held before
    copies(1)
    await settle()
    wait(1_000)
    expect(reads(h).pages).toBe(2)
    copies(2)
    await settle()
    wait(10 * 60_000)
    expect(reads(h).pages).toBe(2)
  })

  it('stops reading ten minutes after the purchase, shown or not', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    const times = await readTimes(h, 11 * 60_000, 'pages', () => page(h, []))
    // The last at 9 min 31 s; the next would come past the ten minutes.
    expect(times.at(-1)).toBe(571_000)
    expect(times.filter((t) => t >= 151_000)).toHaveLength(15)
    wait(BOUGHT_FOR_MS)
    expect(reads(h).pages).toBe(times.length)
  })

  it('a quiet read that fails keeps the page shown, not failed', async () => {
    const h = await signedIn()
    open(h, [`urn:decentraland:matic:collections-v2:${BOW}:3`])
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    wait(1_000)
    page(h, [], true)
    expect(h.session().backpack.failed).toBe(false)
    expect(h.session().backpack.list.map((w) => w.urn)).toEqual([`urn:decentraland:matic:collections-v2:${BOW}:3`])
  })

  it.each([
    ['another account', { buyer: OTHER }],
    ['a purchase still settling', { state: 'pending' }],
    ['a NAME', { items: [], name: 'mojito', mode: 'live' }]
  ])('reads nothing for %s', async (_name, over) => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], over)
    wait(60_000)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
  })

  it('a purchase heard again (its Go to backpack) starts nothing new', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    wait(1_000)
    page(h, [`urn:decentraland:matic:collections-v2:${HAT}:7`])
    emotes(h, [])
    await settle()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { next: 'backpack' })
    wait(60_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
  })
})

describe('the Backpack when the player comes back to this tab', () => {
  const comeBack = (): void => {
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { get: () => state, configurable: true })
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
    }
  }
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true })
  })

  it('reads at once, open, then after 3 s, 6, 12 and 24 s later, then every 30 s, and stops two minutes after (a purchase on the web Shop)', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    comeBack()
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    expect(h.session().backpack.loading).toBe(false)
    for (const [ms, n] of [[3_000, 2], [6_000, 3], [12_000, 4], [24_000, 5], [30_000, 6], [30_000, 7]] as const) {
      answered(h)
      wait(ms)
      expect(reads(h).pages).toBe(n)
    }
    answered(h)
    wait(10 * 60_000)
    expect(reads(h).pages).toBe(7)
  })

  it('a purchase read waits while the read of the return is unanswered', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    comeBack()
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    answered(h)
    await settle()
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 1 })
  })

  it('a read of the return that never answers holds a purchase read only until its time is out, queueing none', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    comeBack()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    // Every attempt meanwhile reads nothing, and none is kept for later.
    wait(30_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    // Its 30 s over, it failed: the purchase's next attempt (31 s after it) reads.
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 1 })
    wait(500)
    expect(reads(h)).toEqual({ pages: 2, emotes: 1 })
  })

  it('takes the answer of a purchase read under way when the player comes back meanwhile, and waits its step from it', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 0 })
    comeBack()
    wait(900)
    page(h, [], true)
    await settle()
    // Failed at 1.9 s: no read until the return's own next one, 3 s after it came, at 4 s.
    wait(2_099)
    expect(reads(h).pages).toBe(1)
    wait(1)
    expect(reads(h).pages).toBe(2)
  })

  it('the read of the return waits while a purchase read is unanswered', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    wait(1_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 0 })
    comeBack()
    expect(reads(h)).toEqual({ pages: 1, emotes: 0 })
  })

  it("another account signing in doesn't inherit the minute of reads", async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    comeBack()
    expect(reads(h).pages).toBe(1)
    act(() => h.driver.emit({ kind: 'profile', profile: { address: OTHER, name: 'Other', hasClaimedName: false, isGuest: true } }))
    answered(h)
    wait(60_000)
    expect(reads(h).pages).toBe(1)
  })

  it('reads nothing with the Backpack closed', async () => {
    const h = await signedIn()
    h.driver.clearSent()
    comeBack()
    wait(60_000)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
  })
})

describe('the owned emotes at each opening of the Backpack', () => {
  it('are read again, quietly: the list shown stays until the new one comes, which holds an emote received since', async () => {
    const h = await signedIn()
    open(h)
    act(() => h.session().backpack.toggle())
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf('getEmotes')).toEqual([{ kind: 'getEmotes', fresh: true }, { kind: 'getEmotes', fresh: true }])
    expect(h.session().emotes.loading).toBe(false)
    emotes(h, [`urn:decentraland:matic:collections-v2:${BOW}:0`])
    expect(h.session().emotes.list).toHaveLength(1)
  })
})
