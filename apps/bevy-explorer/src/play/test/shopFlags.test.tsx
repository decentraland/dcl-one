import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { primeRemoteFlags, REMOTE_FLAG, remoteFlag, remoteFlagVariant } from '@dcl/one-ui/apps/shop/remote-flags'
import { flagQueries, useShopFlag } from '@dcl/one-ui/apps/shop/flagsQuery'

function host(): { client: QueryClient; wrapper: ({ children }: { children: React.ReactNode }) => React.JSX.Element } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { client, wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> }
}

afterEach(() => {
  vi.unstubAllGlobals()
  primeRemoteFlags(null)
})

// The /play page is Sites': it reads the Shop's flags as the web Shop does, from this site's own reading
// (/internal/feature-flags), never from the feature-flags service, which refuses some of its origins.
const SITE_FLAGS = '/internal/feature-flags?variants=1'

describe('the Shop rollout flags', () => {
  it("reads the web Shop key from this site's reading of the flags, never from the service", async () => {
    const f = vi.fn(async (_input: RequestInfo | URL) => Response.json({ flags: { 'dapps-shop-creator-sales': true }, variants: {} }))
    vi.stubGlobal('fetch', f)
    const { wrapper } = host()
    const { result } = renderHook(() => useShopFlag(REMOTE_FLAG.creatorSales), { wrapper })
    // Not known until the site answers.
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current).toBe(true))
    expect(f.mock.calls.map(([url]) => String(url))).toEqual([SITE_FLAGS])
    // The web Shop's fetchers read the same answer from their module.
    expect(remoteFlag(REMOTE_FLAG.creatorSales)).toBe(true)
  })

  it("hands the web Shop the variants too, so a page it opens next keeps My Store's address list", async () => {
    const list = `0x${'a'.repeat(40)}`
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ flags: { 'dapps-shop-my-store': true }, variants: { 'dapps-shop-my-store': list } })))
    const { wrapper } = host()
    const { result } = renderHook(() => useShopFlag(REMOTE_FLAG.myStore), { wrapper })
    await waitFor(() => expect(result.current).toBe(true))
    expect(remoteFlagVariant(REMOTE_FLAG.myStore)).toBe(list)
  })

  it.each([
    ['the site has no reading yet', () => Response.json({ error: 'flags unavailable' }, { status: 503 })],
    ['the answer is malformed', () => Response.json({ flags: { 'dapps-shop-creator-sales': 'yes' } })]
  ])('is off when %s', async (_name, answer) => {
    vi.stubGlobal('fetch', vi.fn(async () => answer()))
    const { client, wrapper } = host()
    const { result } = renderHook(() => useShopFlag(REMOTE_FLAG.creatorSales), { wrapper })
    await waitFor(() => expect(client.getQueryState(flagQueries.dapps().queryKey)?.status).toBe('error'))
    expect(result.current).toBe(false)
  })

  it('keeps its last answer while a refetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ flags: { 'dapps-shop-creator-sales': true }, variants: {} })))
    const { client, wrapper } = host()
    const { result } = renderHook(() => useShopFlag(REMOTE_FLAG.creatorSales), { wrapper })
    await waitFor(() => expect(result.current).toBe(true))
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    await act(() => client.refetchQueries({ queryKey: flagQueries.dapps().queryKey }))
    expect(result.current).toBe(true)
  })
})
