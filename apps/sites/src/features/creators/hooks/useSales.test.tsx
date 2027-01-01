// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import type { Item } from '@/data/lib/creators/items'
import type { ItemListing } from '@/data/lib/creators/listings'
import { ListingChangedError, SellItemError, type ReviewedOrder } from '@/data/lib/creators/sales'
import { ReviewEndedError } from '@shop/model/review'

const sales = vi.hoisted(() => ({ updatePrice: vi.fn(), removeListing: vi.fn(), sellItem: vi.fn(), prepareOrderCancel: vi.fn() }))
vi.mock('@/data/lib/creators/sales', async importOriginal => ({ ...(await importOriginal<object>()), ...sales }))
vi.mock('@/data/lib/creators/analytics', async importOriginal => ({ ...(await importOriginal<object>()), track: vi.fn() }))
// The account's sign-in: `signIn` counts sign-ins (a new one of the same account included), `identity` is whether any is on.
// `relayed` counts the transactions handed to the relay, which takes one only while its `live` holds (metaTransaction.ts).
const auth = vi.hoisted(() => ({ signIn: 1, identity: true, relayed: 0 }))
vi.mock('@/data/lib/creators/auth', async importOriginal => {
  const { ReviewEndedError } = await import('@shop/model/review')
  return {
    ...(await importOriginal<object>()),
    identityOf: () => (auth.identity ? {} : null),
    heldSignIn: () => {
      const at = auth.signIn
      return () => auth.identity && auth.signIn === at
    },
    sendContractTransaction: async (_session: unknown, _call: unknown, options?: { live?: () => boolean }) => {
      if (options?.live && !options.live()) throw new ReviewEndedError()
      auth.relayed++
      return '0xhash'
    }
  }
})

const { usePreparedOrder, useRemoveListing, useSellItem, useUpdatePrice } = await import('./useSales')

const ADDRESS = '0x00000000000000000000000000000000000000aa'
const collection = { id: 'c-1', contractAddress: '0x00000000000000000000000000000000000000c0' } as Collection
const item = { id: 'i-1', tokenId: '3' } as Item
const listing: ItemListing = { itemId: '3', tradeId: 'trade-1', currency: 'credits', credits: 50 }
const provider = { request: vi.fn() }
const managed: Session = { address: ADDRESS, kind: 'managed', provider }
const web3: Session = { address: ADDRESS, kind: 'web3', provider }
const order = { trade: { id: 'trade-1' }, address: ADDRESS, chainId: 80002 } as unknown as ReviewedOrder

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  Object.values(sales).forEach(mock => mock.mockReset())
  auth.signIn = 1
  auth.identity = true
  auth.relayed = 0
})

describe('when a creator re-prices a listing', () => {
  it('should require the old order to be provably theirs only when the in-app wallet signs the new one', async () => {
    sales.updatePrice.mockResolvedValue({ itemId: '3', tradeId: 'trade-2' })
    const review = { live: () => true, seen: undefined }
    for (const [session, signsWithoutAsking, prepared] of [
      [managed, true, { order, review }],
      [web3, false, undefined]
    ] as const) {
      const { result } = renderHook(() => useUpdatePrice(session), { wrapper })
      await result.current.mutateAsync({ collection, item, tradeId: 'trade-1', price: { kind: 'credits', credits: 80 }, prepared })
      expect(sales.updatePrice.mock.lastCall?.[1]).toMatchObject({ signsWithoutAsking })
      expect(sales.updatePrice.mock.lastCall?.[2]).toBe(prepared?.order)
    }
  })

  it("should take down nothing an email account's wallet didn't prepare", async () => {
    const update = renderHook(() => useUpdatePrice(managed), { wrapper }).result
    await expect(
      update.current.mutateAsync({ collection, item, tradeId: 'trade-1', price: { kind: 'credits', credits: 80 } })
    ).rejects.toBeInstanceOf(SellItemError)
    const remove = renderHook(() => useRemoveListing(managed), { wrapper }).result
    await expect(remove.current.mutateAsync({ collection, item, listing })).rejects.toBeInstanceOf(SellItemError)
    expect([sales.updatePrice.mock.calls.length, sales.removeListing.mock.calls.length]).toEqual([0, 0])
  })
})

describe("when an email account's listing is about to be taken down or re-priced", () => {
  const prepared = (session: Session | null, shown = listing, again = 0) =>
    renderHook(({ shown, again }) => usePreparedOrder(session, collection, shown, again), {
      wrapper,
      initialProps: { shown, again }
    })

  it("should read nothing for a browser wallet's listing", () => {
    expect(prepared(web3).result.current).toEqual({ kind: 'off' })
    expect(prepared(managed, { ...listing, tradeId: undefined }).result.current).toEqual({ kind: 'off' })
    expect(sales.prepareOrderCancel).not.toHaveBeenCalled()
  })

  it('should be ready once read, only while the sign-in it was read under lasts', async () => {
    sales.prepareOrderCancel.mockResolvedValue(order)
    const { result } = prepared(managed)
    expect(result.current).toEqual({ kind: 'reading' })
    await waitFor(() => expect(result.current.kind).toBe('ready'))
    expect(sales.prepareOrderCancel).toHaveBeenCalledWith(
      { tradeId: 'trade-1', contractAddress: collection.contractAddress, itemId: '3' },
      listing,
      ADDRESS,
      expect.any(Number),
      expect.anything()
    )
    const ready = result.current as Extract<typeof result.current, { kind: 'ready' }>
    expect([ready.order, ready.review.live()]).toEqual([order, true])
    auth.signIn++
    expect(ready.review.live()).toBe(false)
  })

  it('should end the review once its dialog closes or the order is read again, and keep it while neither happens', async () => {
    sales.prepareOrderCancel.mockResolvedValue(order)
    const { result, rerender, unmount } = prepared(managed)
    await waitFor(() => expect(result.current.kind).toBe('ready'))
    const first = (result.current as Extract<typeof result.current, { kind: 'ready' }>).review
    rerender({ shown: { ...listing }, again: 0 })
    expect(first.live()).toBe(true)
    rerender({ shown: listing, again: 1 })
    expect(first.live()).toBe(false)
    await waitFor(() => expect(result.current.kind).toBe('ready'))
    const second = (result.current as Extract<typeof result.current, { kind: 'ready' }>).review
    expect([first.live(), second.live()]).toEqual([false, true])
    unmount()
    expect(second.live()).toBe(false)
  })

  describe('and the cancellation or the new order is still on its way', () => {
    const CALL = { contractAddress: '0x00000000000000000000000000000000000000d0', data: '0x6f773280' }
    const INTENT = {} as never
    const TRADE = {} as never
    let release!: () => void
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
      const held = new Promise<void>(resolve => (release = resolve))
      sales.removeListing.mockImplementation(async (_ref, deps: { sendCancel: (call: unknown, intent: never) => Promise<string> }) => {
        await held
        await deps.sendCancel(CALL, INTENT)
      })
      sales.updatePrice.mockImplementation(async (_params, deps: { createTrade: (trade: never) => Promise<string> }) => {
        await held
        return { itemId: '3', tradeId: await deps.createTrade(TRADE) }
      })
      // Listing again once the old order is down: only the new order is signed and stored.
      sales.sellItem.mockImplementation(async (_params, deps: { createTrade: (trade: never) => Promise<string> }) => ({
        itemId: '3',
        tradeId: await deps.createTrade(TRADE)
      }))
      fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { id: 'trade-2' } }), { status: 201 }))
      vi.stubGlobal('fetch', fetchMock)
      sales.prepareOrderCancel.mockResolvedValue(order)
    })

    afterEach(() => vi.unstubAllGlobals())

    async function underReview() {
      const view = prepared(managed)
      await waitFor(() => expect(view.result.current.kind).toBe('ready'))
      const ready = view.result.current as Extract<typeof view.result.current, { kind: 'ready' }>
      return { view, ready: { order: ready.order, review: ready.review } }
    }

    it.each<[string, (view: Awaited<ReturnType<typeof underReview>>['view']) => void, number]>([
      ['the dialog stays open on the same order', () => undefined, 1],
      ['the dialog closes', view => view.unmount(), 0],
      ['the order is read again', view => view.rerender({ shown: listing, again: 1 }), 0]
    ])('should hand the relay a held cancellation only if its review lasts: %s', async (_when, end, relayed) => {
      const { view, ready } = await underReview()
      const remove = renderHook(() => useRemoveListing(managed), { wrapper }).result
      const sent = remove.current.mutateAsync({ collection, item, listing, prepared: ready })
      end(view)
      release()
      if (relayed) await sent
      else await expect(sent).rejects.toBeInstanceOf(ReviewEndedError)
      expect(auth.relayed).toBe(relayed)
    })

    it.each<[string, (view: Awaited<ReturnType<typeof underReview>>['view']) => void, number]>([
      ['the dialog stays open on the same order', () => undefined, 1],
      ['the dialog closes', view => view.unmount(), 0],
      ['the order is read again', view => view.rerender({ shown: listing, again: 1 }), 0]
    ])('should store a held new order only if its review lasts: %s', async (_when, end, posted) => {
      const { view, ready } = await underReview()
      const update = renderHook(() => useUpdatePrice(managed), { wrapper }).result
      const sent = update.current.mutateAsync({ collection, item, tradeId: 'trade-1', price: { kind: 'credits', credits: 80 }, prepared: ready })
      end(view)
      release()
      if (posted) await sent
      else await expect(sent).rejects.toBeInstanceOf(ReviewEndedError)
      expect(fetchMock).toHaveBeenCalledTimes(posted)
    })

    it('should list the new order again once the old one is down, under the same review, until the dialog closes', async () => {
      const { view, ready } = await underReview()
      const sell = renderHook(() => useSellItem(managed), { wrapper }).result
      const relist = () =>
        sell.current.mutateAsync({
          collection,
          item,
          price: { kind: 'credits', credits: 80 },
          beneficiary: ADDRESS,
          expiresAt: Date.now() + 86_400_000,
          review: ready.review
        })
      await expect(relist()).resolves.toMatchObject({ tradeId: 'trade-2' })
      await expect(relist()).resolves.toMatchObject({ tradeId: 'trade-2' })
      view.unmount()
      await expect(relist()).rejects.toBeInstanceOf(ReviewEndedError)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  it.each<[string, unknown, string]>([
    ["isn't the one on screen", new ListingChangedError(), 'changed'],
    ['is gone', new SellItemError('not_listed', 'gone'), 'gone'],
    ["can't be read", new Error('unavailable (500)'), 'unread']
  ])('should say when the order %s', async (_when, error, kind) => {
    sales.prepareOrderCancel.mockRejectedValue(error)
    const { result } = prepared(managed)
    await waitFor(() => expect(result.current.kind).toBe(kind))
  })

  it('should read it again for a new sign-in during the read, and give up once signed out', async () => {
    sales.prepareOrderCancel.mockImplementationOnce(async () => {
      auth.signIn++
      return order
    })
    sales.prepareOrderCancel.mockResolvedValueOnce(order)
    const renewed = prepared(managed).result
    await waitFor(() => expect(renewed.current.kind).toBe('ready'))
    expect(sales.prepareOrderCancel).toHaveBeenCalledTimes(2)
    expect((renewed.current as Extract<typeof renewed.current, { kind: 'ready' }>).review.live()).toBe(true)

    sales.prepareOrderCancel.mockReset().mockImplementationOnce(async () => {
      auth.identity = false
      return order
    })
    const signedOut = prepared(managed).result
    await waitFor(() => expect(signedOut.current.kind).toBe('unread'))
    expect(sales.prepareOrderCancel).toHaveBeenCalledTimes(1)
  })

  it('should drop a late answer for the listing it showed before, and read again when asked', async () => {
    let release!: (value: ReviewedOrder) => void
    sales.prepareOrderCancel.mockImplementationOnce(() => new Promise(resolve => (release = resolve)))
    sales.prepareOrderCancel.mockRejectedValueOnce(new ListingChangedError())
    const { result, rerender } = prepared(managed)
    rerender({ shown: { ...listing, credits: 60 }, again: 0 })
    await waitFor(() => expect(result.current.kind).toBe('changed'))
    await act(async () => release(order))
    expect(result.current.kind).toBe('changed')

    sales.prepareOrderCancel.mockResolvedValueOnce(order)
    rerender({ shown: { ...listing, credits: 60 }, again: 1 })
    await waitFor(() => expect(result.current.kind).toBe('ready'))
    expect(sales.prepareOrderCancel).toHaveBeenCalledTimes(3)
  })
})

describe("when what an item is on sale for changes", () => {
  const told = () => (JSON.parse(localStorage.getItem('dcl-shop-sale-changes:v1') ?? '[]') as { sale: string }[]).map(c => c.sale)
  beforeEach(() => localStorage.clear())
  const sell = () => renderHook(() => useSellItem(web3), { wrapper }).result.current.mutateAsync({ collection, item, price: { kind: 'credits', credits: 50 }, beneficiary: ADDRESS, expiresAt: 0 })
  const remove = () => renderHook(() => useRemoveListing(web3), { wrapper }).result.current.mutateAsync({ collection, item, listing })
  const reprice = () => renderHook(() => useUpdatePrice(web3), { wrapper }).result.current.mutateAsync({ collection, item, tradeId: 'trade-1', price: { kind: 'mana', manaWei: 7n } })

  it('should tell My Store in other tabs, only once it is confirmed, and with the last change of each item', async () => {
    sales.sellItem.mockRejectedValue(new Error('refused'))
    sales.removeListing.mockRejectedValue(new Error('reverted'))
    await expect(sell()).rejects.toThrow()
    await expect(remove()).rejects.toThrow()
    expect(told()).toEqual([])
    sales.sellItem.mockResolvedValue(listing)
    await sell()
    expect(told()).toEqual(['credits:trade-1'])
    sales.updatePrice.mockResolvedValue({ itemId: '3', tradeId: 'trade-2', currency: 'mana', manaWei: 7n })
    await reprice()
    expect(told()).toEqual(['mana:7'])
    sales.removeListing.mockResolvedValue(undefined)
    await remove()
    expect(told()).toEqual(['off'])
  })

  it('should tell that it is off sale when the old price was taken down and the new one failed', async () => {
    sales.updatePrice.mockImplementation(async (_params: unknown, deps: { onCancelled: (terms: unknown) => void }) => {
      deps.onCancelled({})
      throw new Error('refused')
    })
    await expect(reprice()).rejects.toThrow()
    expect(told()).toEqual(['off'])
  })

  it('should end well with a storage that takes nothing', async () => {
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full')
    })
    sales.removeListing.mockResolvedValue(undefined)
    await expect(remove()).resolves.toBeUndefined()
    full.mockRestore()
  })
})
