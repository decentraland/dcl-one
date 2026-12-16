// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Entity } from '@dcl/schemas'
import type { Collection } from '@/data/lib/creators/collections'
import { ItemType, type Item } from '@/data/lib/creators/items'

const catalyst = vi.hoisted(() => ({ fetchEntitiesByPointers: vi.fn() }))
vi.mock('@/data/lib/creators/catalyst', async importOriginal => ({
  ...(await importOriginal<typeof import('@/data/lib/creators/catalyst')>()),
  ...catalyst
}))

const { useVisibleItems } = await import('./useItemSync')

const collection = { id: 'c1', isPublished: true } as Collection
const representation = (file: string) => ({ bodyShapes: ['male'], mainFile: file, contents: [file] })
const sent = {
  id: 'sent',
  name: 'Sent',
  urn: 'urn:sent',
  isPublished: true,
  isApproved: true,
  type: ItemType.WEARABLE,
  thumbnail: 'thumbnail.png',
  data: { category: 'hat', representations: [representation('a.glb')] },
  contents: { 'a.glb': 'bafysent', 'thumbnail.png': 'bafythumb' }
} as unknown as Item
const unsent: Item = {
  ...sent,
  id: 'unsent',
  urn: 'urn:unsent',
  hasUnsentFiles: true,
  data: { category: 'hat', representations: [representation('b.glb')] },
  contents: { 'b.glb': 'bafysecret', 'thumbnail.png': 'bafynewthumb' }
}
const entity = {
  id: 'bafyentity',
  content: [
    { file: 'a.glb', hash: 'bafyapproved' },
    { file: 'thumbnail.png', hash: 'bafyoldthumb' }
  ],
  metadata: { id: 'urn:unsent', name: 'Old', data: { category: 'hat', representations: [representation('a.glb')] } }
} as unknown as Entity
const items = [sent, unsent]

function renderVisible(readsUnsentFiles: boolean, subject = items) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return renderHook(() => useVisibleItems(collection, subject, readsUnsentFiles), { wrapper })
}

beforeEach(() => {
  catalyst.fetchEntitiesByPointers.mockReset().mockResolvedValue([entity])
})

describe('useVisibleItems', () => {
  it('gives who can edit the items the stored ones, asking for no entity', () => {
    const { result } = renderVisible(true)
    expect(result.current.items).toBe(items)
    expect(catalyst.fetchEntitiesByPointers).not.toHaveBeenCalled()
  })

  it('gives everyone the stored items while none has unsent files', () => {
    const subject = [sent]
    const { result } = renderVisible(false, subject)
    expect(result.current.items).toBe(subject)
    expect(catalyst.fetchEntitiesByPointers).not.toHaveBeenCalled()
  })

  it('gives anyone else the approved version, and never an unsent hash, not even while it loads', async () => {
    const { result } = renderVisible(false)
    expect(result.current.missing).toEqual(new Map([['unsent', 'loading']]))
    expect(JSON.stringify(result.current.items)).not.toContain('bafysecret')

    await waitFor(() => expect(result.current.missing.size).toBe(0))
    expect(result.current.items[0]).toBe(sent)
    expect(result.current.items[1]).toMatchObject({
      contents: { 'a.glb': 'bafyapproved', 'thumbnail.png': 'bafynewthumb' },
      isApprovedVersion: true
    })
    expect([...result.current.replaced]).toEqual(['unsent'])
    expect(JSON.stringify(result.current.items)).not.toContain('bafysecret')
  })

  it.each([
    ['none', 'was never approved', () => Promise.resolve([])],
    ['failed', 'could not be looked up', () => Promise.reject(new Error('down'))]
  ])('says %s when the approved version %s', async (reason, _why, answer) => {
    catalyst.fetchEntitiesByPointers.mockImplementation(answer)
    const { result } = renderVisible(false)
    await waitFor(() => expect(result.current.missing.get('unsent')).toBe(reason))
    expect(result.current.items[1].contents).toEqual({ 'thumbnail.png': 'bafynewthumb' })
  })
})
