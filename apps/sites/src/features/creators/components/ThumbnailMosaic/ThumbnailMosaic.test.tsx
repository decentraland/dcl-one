// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { describe, expect, it } from 'vitest'
import { render as rtlRender, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement, ReactNode } from 'react'
import { TranslationProvider } from '@/data/lib/creators/intl'
import { ThumbnailMosaic } from './ThumbnailMosaic'

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <TranslationProvider>{children}</TranslationProvider>
  </QueryClientProvider>
)
const published = (hash: string, rarity?: string) => ({ item: { isPublished: true }, hash, rarity })
const render = (ui: ReactElement) => rtlRender(ui, { wrapper })

describe('ThumbnailMosaic', () => {
  it('renders one cell per thumbnail, capped at four, and exposes the count for the layout', () => {
    render(<ThumbnailMosaic thumbnails={['a', 'b', 'c', 'd', 'e'].map(hash => published(hash))} />)
    expect(screen.getAllByTestId('thumbnail-mosaic-cell')).toHaveLength(4)
    expect(screen.getByTestId('thumbnail-mosaic')).toHaveAttribute('data-count', '4')
  })

  it('marks each cell with its item rarity', () => {
    render(<ThumbnailMosaic thumbnails={[published('a', 'mythic'), published('b')]} />)
    const [mythic, plain] = screen.getAllByTestId('thumbnail-mosaic-cell')
    expect(mythic.firstElementChild).toHaveAttribute('data-rarity', 'mythic')
    expect(plain.firstElementChild).not.toHaveAttribute('data-rarity')
  })

  it('gives the public URL to a published image only, not to one with changes not sent to review', () => {
    const unsent = { item: { isPublished: true, unsentChanges: 'visible' as const }, hash: 'b' }
    render(<ThumbnailMosaic thumbnails={[published('a'), unsent]} />)
    const [sent, held] = screen.getAllByTestId('thumbnail-mosaic-cell')
    expect(sent.querySelector('img')).toHaveAttribute('src', expect.stringContaining('/storage/contents/a'))
    expect(held.querySelector('img')).toBeNull()
  })

  it('labels an empty collection, but not one that is still loading or just has no thumbnails', () => {
    const { rerender } = render(<ThumbnailMosaic thumbnails={[]} empty />)
    expect(screen.getByTestId('thumbnail-mosaic-empty')).toHaveTextContent('No items')

    rerender(<ThumbnailMosaic thumbnails={[]} empty loading />)
    expect(screen.queryByTestId('thumbnail-mosaic-empty')).not.toBeInTheDocument()

    rerender(<ThumbnailMosaic thumbnails={[]} />)
    expect(screen.queryByTestId('thumbnail-mosaic-empty')).not.toBeInTheDocument()
  })

  it('keeps the empty glyph but drops the label where the cover is too small for it', () => {
    render(<ThumbnailMosaic thumbnails={[]} empty showEmptyLabel={false} />)
    expect(screen.getByTestId('thumbnail-mosaic-empty')).toBeInTheDocument()
    expect(screen.getByTestId('thumbnail-mosaic-empty')).not.toHaveTextContent('No items')
  })

  it('shows a skeleton instead of cells while loading', () => {
    render(<ThumbnailMosaic thumbnails={[]} loading />)
    expect(screen.getByTestId('thumbnail-mosaic-loading')).toBeInTheDocument()
    expect(screen.queryByTestId('thumbnail-mosaic-cell')).not.toBeInTheDocument()
  })
})
