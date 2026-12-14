// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ShopFavoriteCardActions, type ShopFavoriteCardCart } from './ShopFavorites'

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
