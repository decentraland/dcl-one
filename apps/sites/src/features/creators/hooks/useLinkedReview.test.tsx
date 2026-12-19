// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Session } from '@/data/lib/creators/auth'
import { fetchPublicContent } from '@/data/lib/creators/builder'
import type { Collection } from '@/data/lib/creators/collections'
import type { ThirdParty } from '@/data/lib/creators/thirdParty'
import { useLinkedApprovalFlow } from './useLinkedReview'

const linked = vi.hoisted(() => ({ prepareLinkedApproval: vi.fn(), deployLinkedItems: vi.fn() }))
vi.mock('@/data/lib/creators/approveLinkedCollection', async importOriginal => ({
  ...(await importOriginal<typeof import('@/data/lib/creators/approveLinkedCollection')>()),
  ...linked
}))
vi.mock('@/data/lib/creators/analytics', () => ({ track: vi.fn(), errorCode: () => 'unknown' }))

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
)

it('deploys a linked collection from the files anyone can read', async () => {
  linked.prepareLinkedApproval.mockResolvedValue({ needsRoot: false, pendingItems: [{ id: 'i1' }] })
  linked.deployLinkedItems.mockResolvedValue({ deployed: [], failed: [] })
  const { result } = renderHook(
    () =>
      useLinkedApprovalFlow(
        { address: '0xcurator' } as Session,
        { id: 'c1' } as Collection,
        { id: 'urn:tp' } as ThirdParty,
        { pendingIds: new Set(), reviewedHashes: new Map() }
      ),
    { wrapper }
  )
  await act(() => result.current.start())
  await act(() => result.current.runDeploy())
  expect(result.current.view).toEqual({ kind: 'success' })
  expect(linked.deployLinkedItems.mock.calls[0][2].fetchContent).toBe(fetchPublicContent)
})
