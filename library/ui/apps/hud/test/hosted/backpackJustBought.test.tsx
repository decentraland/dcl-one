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

// What a purchase in this page says it bought waits in the Backpack, as its message describes it, until the server lists
// it: only for the account that bought, at most ten minutes, and nothing from a message not in the shape asked for.
const ME = `0x${'a1'.repeat(20)}`
const OTHER = `0x${'b2'.repeat(20)}`
const HAT = `0x${'c3'.repeat(20)}`
const BOW = `0x${'d4'.repeat(20)}`
const HAT_URN = `urn:decentraland:amoy:collections-v2:${HAT}:7`
const BOW_URN = `urn:decentraland:amoy:collections-v2:${BOW}:0`
const QUERY = { page: 0, pageSize: 16 }

const hatShown = { contract: HAT, itemId: '7', urn: HAT_URN, name: 'Top Hat', category: 'hat', rarity: 'rare' }
const bowShown = { contract: BOW, itemId: '0', urn: BOW_URN, name: 'Bow', category: 'emote', rarity: 'epic' }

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

const wearable = (urn: string, amount?: number): Wearable => ({ urn, name: urn, rarity: 'rare', category: 'hat', equipped: false, ...(amount != null ? { amount } : {}) })
const emote = (urn: string): Emote => ({ urn, name: urn, rarity: 'epic' })
const page = (h: Harness, items: Wearable[]): void =>
  act(() => h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items, total: items.length, requestId: h.driver.last('catalogQuery')!.requestId! } as SceneToPage))
const emotes = (h: Harness, urns: string[]): void => act(() => h.driver.emit({ kind: 'emotes', emotes: urns.map(emote), requestId: h.driver.last('getEmotes')?.requestId }))

function open(h: Harness, shown: Wearable[] = []): void {
  act(() => h.session().backpack.toggle())
  h.driver.emit({ kind: 'wearables', equipped: [] })
  act(() => h.session().backpack.query(QUERY))
  page(h, shown)
  emotes(h, [])
}

const waiting = (h: Harness) => h.session().backpack.justBought ?? []
const wait = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('what was just bought in this page, before the server lists it', () => {
  it('waits as its message describes it, each line once, with the copies bought', async () => {
    const h = await signedIn()
    bought('op-1', [{ contract: HAT, itemId: '7', quantity: 2 }, { contract: BOW, itemId: '0' }], { shown: [hatShown, bowShown] })
    expect(waiting(h)).toEqual([
      { key: `${HAT}:7`, count: 2, at: expect.any(Number), item: { urn: HAT_URN, name: 'Top Hat', category: 'hat', rarity: 'rare', smart: false } },
      { key: `${BOW}:0`, count: 1, at: expect.any(Number), item: { urn: BOW_URN, name: 'Bow', category: 'emote', rarity: 'epic', smart: false } }
    ])
    // Another copy bought later adds to the same one.
    bought('op-2', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    expect(waiting(h).find((b) => b.key === `${HAT}:7`)).toMatchObject({ count: 3 })
  })

  it('takes nothing from a purchase of another account, or not over', async () => {
    const h = await signedIn()
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown], buyer: OTHER })
    bought('op-2', [{ contract: HAT, itemId: '7' }], { shown: [hatShown], state: 'pending' })
    expect(waiting(h)).toEqual([])
  })

  it.each([
    ['not a list', { shown: 'Top Hat' }],
    ['a line it does not buy', { shown: [{ ...hatShown, itemId: '8' }] }],
    ['the same line twice', { shown: [hatShown, hatShown] }],
    ["another item's urn", { shown: [{ ...hatShown, urn: BOW_URN }] }],
    ['a urn of another kind', { shown: [{ ...hatShown, urn: `https://example.com/${HAT}/7` }] }],
    ['a name too long', { shown: [{ ...hatShown, name: 'x'.repeat(121) }] }],
    ['an empty name', { shown: [{ ...hatShown, name: '  ' }] }],
    ['a category of another shape', { shown: [{ ...hatShown, category: '<b>hat</b>' }] }],
    ['a base rarity', { shown: [{ ...hatShown, rarity: 'base' }] }],
    ['smart that is not true', { shown: [{ ...hatShown, smart: 'yes' }] }]
  ])('a `shown` with %s describes nothing, and the purchase still counts', async (_name, over) => {
    const h = await signedIn()
    open(h)
    h.driver.clearSent()
    bought('op-1', [{ contract: HAT, itemId: '7' }], over)
    expect(waiting(h)).toEqual([{ key: `${HAT}:7`, count: 1, at: expect.any(Number) }])
    // The Backpack reads again for it as before.
    wait(3_000)
    expect(h.driver.sentOf('catalogQuery')).toHaveLength(1)
  })

  it('leaves once the server lists it with the copies bought', async () => {
    const h = await signedIn()
    open(h)
    bought('op-1', [{ contract: HAT, itemId: '7', quantity: 2 }], { shown: [hatShown] })
    wait(3_000)
    page(h, [wearable(`${HAT_URN}:1`, 1)])
    expect(waiting(h)).toHaveLength(1)
    wait(6_000)
    page(h, [wearable(`${HAT_URN}:1`, 2)])
    expect(waiting(h)).toEqual([])
  })

  it('is dropped quietly ten minutes after the purchase, with the Backpack closed too', async () => {
    const h = await signedIn()
    bought('op-1', [{ contract: BOW, itemId: '0' }], { shown: [bowShown] })
    wait(BOUGHT_FOR_MS - 1)
    expect(waiting(h)).toHaveLength(1)
    wait(1)
    expect(waiting(h)).toEqual([])
  })

  describe('a cart receipt said again after a reload', () => {
    const listed = (lastAcquiredAt: number): Wearable => ({ ...wearable(`${HAT_URN}:1`, 1), lastAcquiredAt })

    it('waits for nothing when the page shows a copy that came once it was bought, or just before', async () => {
      const h = await signedIn()
      const boughtAt = Date.now() - 2 * 60_000
      open(h, [listed(Math.floor(boughtAt / 1000) - 20)])
      bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown], cartReceipt: { boughtAt } })
      expect(waiting(h)).toEqual([])
    })

    it('still waits for the copy bought when the copy shown came well before it', async () => {
      const h = await signedIn()
      const boughtAt = Date.now() - 2 * 60_000
      open(h, [listed(Math.floor(boughtAt / 1000) - 10 * 60)])
      bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown], cartReceipt: { boughtAt } })
      expect(waiting(h)).toEqual([expect.objectContaining({ key: `${HAT}:7`, count: 2 })])
    })

    it('still waits for a copy that came outside the small margin before it was bought', async () => {
      const h = await signedIn()
      const boughtAt = Date.now() - 2 * 60_000
      open(h, [listed(Math.floor(boughtAt / 1000) - 45)])
      bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown], cartReceipt: { boughtAt } })
      expect(waiting(h)).toEqual([expect.objectContaining({ key: `${HAT}:7`, count: 2 })])
    })

    it('leaves a second copy bought right after the first to be waited for, when its purchase is heard as it happens', async () => {
      const h = await signedIn()
      open(h, [listed(Math.floor(Date.now() / 1000) - 5)])
      bought('op-2', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
      expect(waiting(h)).toEqual([expect.objectContaining({ key: `${HAT}:7`, count: 2 })])
    })

    it('still waits when the page doesn\'t show the item', async () => {
      const h = await signedIn()
      open(h)
      bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown], cartReceipt: { boughtAt: Date.now() - 60_000 } })
      expect(waiting(h)).toEqual([expect.objectContaining({ key: `${HAT}:7`, count: 1 })])
    })
  })

  it('is forgotten when another account signs in, with the Backpack open', async () => {
    const h = await signedIn()
    open(h)
    bought('op-1', [{ contract: HAT, itemId: '7' }], { shown: [hatShown] })
    expect(waiting(h)).toHaveLength(1)
    act(() => h.driver.emit({ kind: 'profile', profile: { address: OTHER, name: 'Other', hasClaimedName: false, isGuest: true } }))
    expect(h.session().backpack.open).toBe(true)
    expect(waiting(h)).toEqual([])
  })
})
