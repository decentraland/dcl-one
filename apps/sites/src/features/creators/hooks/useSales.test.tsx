// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import type { Item } from '@/data/lib/creators/items'
import type { ItemListing } from '@/data/lib/creators/listings'
import { ListingChangedError, SellItemError, type ReviewedOrder } from '@/data/lib/creators/sales'

const sales = vi.hoisted(() => ({ updatePrice: vi.fn(), removeListing: vi.fn(), prepareOrderCancel: vi.fn() }))
vi.mock('@/data/lib/creators/sales', async importOriginal => ({ ...(await importOriginal<object>()), ...sales }))
vi.mock('@/data/lib/creators/analytics', async importOriginal => ({ ...(await importOriginal<object>()), track: vi.fn() }))
// The account's sign-in: `signIn` counts sign-ins (a new one of the same account included), `identity` is whether any is on.
const auth = vi.hoisted(() => ({ signIn: 1, identity: true }))
vi.mock('@/data/lib/creators/auth', async importOriginal => ({
  ...(await importOriginal<object>()),
  identityOf: () => (auth.identity ? {} : null),
  heldSignIn: () => {
    const at = auth.signIn
    return () => auth.identity && auth.signIn === at
  }
}))

const { usePreparedOrder, useRemoveListing, useUpdatePrice } = await import('./useSales')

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
})

describe('when a creator re-prices a listing', () => {
  it('should require the old order to be provably theirs only when the in-app wallet signs the new one', async () => {
    sales.updatePrice.mockResolvedValue({ itemId: '3', tradeId: 'trade-2' })
    const review = { live: () => true }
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
