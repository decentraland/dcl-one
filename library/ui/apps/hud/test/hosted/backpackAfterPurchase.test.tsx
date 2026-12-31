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

describe('the Backpack after a purchase in this page', () => {
  it('reads again 3 s after the purchase, then 6, 12 and 24 s later, then every 30 s, quietly, until it shows what was bought', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    wait(2_999)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
    wait(1)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    // Quietly: the page shown stays, with no loading state, until the new one comes.
    expect(h.session().backpack.loading).toBe(false)
    expect(h.session().emotes.loading).toBe(false)
    expect(h.driver.last('getEmotes')).toEqual({ kind: 'getEmotes', fresh: true, requestId: expect.any(Number) })
    expect(h.driver.last('catalogQuery')).toMatchObject({ catalog: 'wearables', ...QUERY })
    answered(h)
    wait(6_000)
    expect(reads(h).pages).toBe(2)
    answered(h)
    wait(12_000)
    expect(reads(h).pages).toBe(3)
    answered(h)
    wait(24_000)
    expect(reads(h).pages).toBe(4)
    answered(h)
    wait(30_000)
    expect(reads(h).pages).toBe(5)
    // Shown, with its token: nothing more is read.
    page(h, [`urn:decentraland:amoy:collections-v2:${HAT}:7:105312291668557186697918027683670432318895095400549111254310977543`])
    expect(h.session().backpack.list.map((w) => w.urn)).toHaveLength(1)
    wait(10 * 60_000)
    expect(reads(h)).toEqual({ pages: 5, emotes: 5 })
  })

  it('an emote bought shows once the emotes read again hold it', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: BOW, itemId: '0' }])
    wait(3_000)
    emotes(h, [`urn:decentraland:matic:collections-v2:${BOW}:0`])
    expect(h.session().emotes.list.map((e) => e.urn)).toEqual([`urn:decentraland:matic:collections-v2:${BOW}:0`])
    answered(h)
    wait(10 * 60_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
  })

  it('reads nothing while the Backpack is closed; opened, it reads once and goes on from there', async () => {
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
    emotes(h, [])
    wait(3_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 2 })
    // Closed again: the next read never comes.
    act(() => h.session().backpack.toggle())
    wait(60_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 2 })
  })

  it('keeps one schedule for a cart of several purchases, until each item shows', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    bought('op-2', [{ contract: BOW, itemId: '0' }])
    wait(3_000)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    page(h, [`urn:decentraland:matic:collections-v2:${HAT}:7`])
    emotes(h, [])
    wait(6_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 2 })
    page(h, [`urn:decentraland:matic:collections-v2:${HAT}:7`])
    emotes(h, [`urn:decentraland:matic:collections-v2:${BOW}:0`])
    wait(10 * 60_000)
    expect(reads(h)).toEqual({ pages: 2, emotes: 2 })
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
      wait(3_000)
      expect(reads(h).pages).toBe(2)
      copies(h, 1)
      wait(6_000)
      expect(reads(h).pages).toBe(3)
      copies(h, 2)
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
    wait(3_000)
    // not in the index yet: the one copy held before
    copies(1)
    wait(6_000)
    expect(reads(h).pages).toBe(2)
    copies(2)
    wait(10 * 60_000)
    expect(reads(h).pages).toBe(2)
  })

  it('stops reading ten minutes after the purchase, shown or not', async () => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    for (let i = 0; i < 30; i++) {
      wait(30_000)
      if (h.driver.sentOf('catalogQuery').length > 0) answered(h)
    }
    const after = reads(h).pages
    expect(after).toBeGreaterThan(10)
    expect(after).toBeLessThan(30)
    wait(BOUGHT_FOR_MS)
    expect(reads(h).pages).toBe(after)
  })

  it('a quiet read that fails keeps the page shown, not failed', async () => {
    const h = await signedIn()
    open(h, [`urn:decentraland:matic:collections-v2:${BOW}:3`])
    bought('op-1', [{ contract: HAT, itemId: '7' }])
    wait(3_000)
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
    wait(3_000)
    page(h, [`urn:decentraland:matic:collections-v2:${HAT}:7`])
    emotes(h, [])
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
