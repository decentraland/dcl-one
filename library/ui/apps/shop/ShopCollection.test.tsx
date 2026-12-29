// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { ShopCollectionBadge, ShopCollectionMosaic } from './ShopCollection'

afterEach(cleanup)

describe('ShopCollectionBadge', () => {
  it('should mark its line to be shown whole only when asked to', () => {
    const line = (wrap?: boolean) => {
      cleanup()
      render(<ShopCollectionBadge href="/collection/a" linkComponent={(props) => <a {...props} />} name="neon nights" wrap={wrap} />)
      return screen.getByRole('link', { name: 'Neon nights' })
    }
    expect(line()).not.toHaveAttribute('data-wrap')
    expect(line(true)).toHaveAttribute('data-wrap', 'true')
  })
})

describe('ShopCollectionMosaic', () => {
  it('should draw each item thumbnail over its rarity, and an empty cell for an item without one', () => {
    render(
      <ShopCollectionMosaic
        items={[
          { id: 'a', rarity: 'epic', thumbnail: '/a.png' },
          { id: 'b', rarity: 'rare', thumbnail: null }
        ]}
      />
    )
    const cells = screen.getAllByTestId('coll-thumb-cell')
    expect(cells[0]!.parentElement).toHaveAttribute('data-count', '2')
    expect(cells[0]!.querySelector('img')).toHaveAttribute('src', '/a.png')
    expect(cells[1]!.querySelector('img')).toBeNull()
    expect(cells.map((cell) => cell.style.backgroundImage === '')).toEqual([false, false])
  })

  it('should draw the pictures a host made, as given, over their rarity', () => {
    render(
      <ShopCollectionMosaic
        cells={[
          { id: 'a', rarity: 'epic', picture: <img src="/small-a.png" alt="" data-host /> },
          { id: 'b', picture: <img src="/small-b.png" alt="" data-host /> },
          { id: 'c', rarity: 'mythic', picture: <img src="/small-c.png" alt="" data-host /> }
        ]}
      />
    )
    const cells = screen.getAllByTestId('coll-thumb-cell')
    expect(cells[0]!.parentElement).toHaveAttribute('data-count', '3')
    expect(cells.map((cell) => cell.querySelector('img[data-host]')?.getAttribute('src'))).toEqual([
      '/small-a.png',
      '/small-b.png',
      '/small-c.png'
    ])
  })

  it('should draw the glow look as rarity thumbnails holding the pictures', () => {
    render(
      <ShopCollectionMosaic
        appearance="glow"
        cells={[{ id: 'a', rarity: 'epic', picture: <img src="/small-a.png" alt="" data-host /> }]}
      />
    )
    const cell = screen.getByTestId('coll-thumb-cell')
    expect(cell.style.backgroundImage).toBe('')
    expect(cell.querySelector('[data-rarity="epic"] img[data-host]')).toHaveAttribute('src', '/small-a.png')
  })

  it('should not type-check with both items and cells', () => {
    // @ts-expect-error A mosaic draws items or the host's cells, not both.
    void (<ShopCollectionMosaic items={[]} cells={[]} />)
    // @ts-expect-error A mosaic needs one of them.
    void (<ShopCollectionMosaic />)
    expect(true).toBe(true)
  })
})
