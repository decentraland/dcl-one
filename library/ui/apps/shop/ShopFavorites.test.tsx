// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ShopFavoriteCardActions,
  ShopFavoriteListCard,
  type ShopFavoriteCardCart,
  type ShopFavoriteListCardData
} from './ShopFavorites'

afterEach(cleanup)

const cart = (onClick = vi.fn()): ShopFavoriteCardCart => ({
  label: 'Add to cart',
  fullLabel: 'In cart',
  full: false,
  itemName: 'Item 7',
  onClick
})

describe('ShopFavoriteCardActions', () => {
  it.each([
    ['alone', undefined],
    ['beside Add to cart', cart()]
  ])('shows a busy action %s as busy and ignores its presses until it settles', (_, withCart) => {
    const onClick = vi.fn()
    const { rerender } = render(
      <ShopFavoriteCardActions action={{ label: 'Remove from list', busy: true, onClick }} cart={withCart} />
    )
    const action = screen.getByRole('button', { name: 'Remove from list' })
    expect(action).toHaveAttribute('aria-busy', 'true')
    expect(action).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(action)
    expect(onClick).not.toHaveBeenCalled()

    rerender(<ShopFavoriteCardActions action={{ label: 'Remove from list', busy: false, onClick }} cart={withCart} />)
    const settled = screen.getByRole('button', { name: 'Remove from list' })
    expect(settled).not.toHaveAttribute('aria-busy')
    expect(settled).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(settled)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('keeps Add to cart pressable while the action beside it is busy', () => {
    const onCart = vi.fn()
    render(
      <ShopFavoriteCardActions
        action={{ label: 'Remove from list', busy: true, onClick: vi.fn() }}
        cart={cart(onCart)}
      />
    )
    fireEvent.click(screen.getByTestId('card-cart'))
    expect(onCart).toHaveBeenCalledTimes(1)
  })
})

const list = (over: Partial<ShopFavoriteListCardData> = {}): ShopFavoriteListCardData => ({
  id: 'l1',
  name: 'Winter fits',
  description: 'Coats and boots',
  isPrivate: true,
  itemsCount: 3,
  href: '/shop/my-favorites/l1',
  previews: [],
  ...over
})
const pictures = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `item-${i}`,
    rarity: 'epic',
    picture: <img src={`/thumb-${i}.png`} alt="" data-picture={i} />
  }))
const card = (data: ShopFavoriteListCardData) => {
  render(
    <ul>
      <ShopFavoriteListCard list={data} />
    </ul>
  )
  return screen.getByTestId('shop-list-row')
}

describe('ShopFavoriteListCard', () => {
  it('should be a list item whose level-2 heading holds its one link, with its privacy, count and description', () => {
    const row = card(list())
    expect(row.tagName).toBe('LI')
    const heading = within(row).getByRole('heading', { level: 2 })
    expect(within(heading).getByRole('link', { name: 'Winter fits' })).toHaveAttribute('href', '/shop/my-favorites/l1')
    expect(within(row).getAllByRole('link')).toHaveLength(1)
    expect(row).toHaveTextContent('Private')
    expect(row).toHaveTextContent('3 items')
    expect(row).toHaveTextContent('Coats and boots')
  })

  it('should say Shared, count one item and leave out an empty description', () => {
    const row = card(list({ isPrivate: false, itemsCount: 1, description: null }))
    expect(row).toHaveTextContent('Shared')
    expect(row).toHaveTextContent('1 item')
    expect(row).not.toHaveTextContent('1 items')
    expect(row.querySelector('p')).toBeNull()
  })

  it('should draw the lists mark and no mosaic without a picture', () => {
    const row = card(list())
    expect(row.querySelector('[data-count]')).toBeNull()
    expect(row.querySelector('img')).toBeNull()
    expect(row.querySelector('svg')).not.toBeNull()
  })

  it.each([1, 2, 3, 4])('should lay %i pictures out in the collection mosaic, each in its own cell', (count) => {
    const row = card(list({ previews: pictures(count) }))
    expect(row.querySelector('[data-count]')).toHaveAttribute('data-count', String(count))
    const cells = within(row).getAllByTestId('coll-thumb-cell')
    expect(cells.map((cell) => cell.querySelector('img')?.dataset.picture)).toEqual(
      Array.from({ length: count }, (_, i) => String(i))
    )
  })

  it('should draw at most four pictures', () => {
    const row = card(list({ previews: pictures(6) }))
    expect(within(row).getAllByTestId('coll-thumb-cell')).toHaveLength(4)
  })
})
