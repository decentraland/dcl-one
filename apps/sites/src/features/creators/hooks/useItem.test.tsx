// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Item } from '@/data/lib/creators/items'

const api = vi.hoisted(() => ({ saveItem: vi.fn() }))
vi.mock('@/data/lib/creators/builder', async importOriginal => ({ ...(await importOriginal<object>()), ...api }))
const preview = vi.hoisted(() => ({ nudgeCollectionPreview: vi.fn() }))
vi.mock('@/data/lib/creators/explorer', async importOriginal => ({ ...(await importOriginal<object>()), ...preview }))

const { useMoveItem } = await import('./useItem')

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>

describe('useMoveItem', () => {
  it('tells a /play tab previewing either collection, the destination first, once the move is saved', async () => {
    api.saveItem.mockResolvedValue({})
    const { result } = renderHook(() => useMoveItem('0xme'), { wrapper })
    result.current.mutate({ item: { id: 'i1', collectionId: 'from' } as Item, collectionId: 'to' })
    await waitFor(() => expect(preview.nudgeCollectionPreview).toHaveBeenCalledTimes(2))
    expect(preview.nudgeCollectionPreview.mock.calls).toEqual([['to'], ['from']])
  })

  it('tells no tab when the move fails', async () => {
    preview.nudgeCollectionPreview.mockClear()
    api.saveItem.mockRejectedValue(new Error('refused'))
    const { result } = renderHook(() => useMoveItem('0xme'), { wrapper })
    result.current.mutate({ item: { id: 'i1', collectionId: 'from' } as Item, collectionId: 'to' })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(preview.nudgeCollectionPreview).not.toHaveBeenCalled()
  })
})
