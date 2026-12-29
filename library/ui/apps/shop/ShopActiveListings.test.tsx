import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ShopActiveListings } from './ShopActiveListings'

const listings = [
  { id: 'a', source: 'On-chain listing', price: '10 MANA', expiry: 'Expires Jan 28, 2028' },
  { id: 'b', source: 'Signed listing', price: '10 MANA', expiry: 'Expires Feb 28, 2028' }
]

describe('ShopActiveListings', () => {
  it('lets the seller choose by keyboard even when the prices match', async () => {
    const user = userEvent.setup()
    const select = vi.fn()
    const { rerender } = render(<ShopActiveListings listings={listings} onSelect={select} />)
    const old = screen.getByRole('radio', { name: /On-chain listing.*10 MANA.*Jan/ })
    expect(old).not.toBeChecked()
    await user.tab()
    expect(old).toHaveFocus()
    await user.keyboard(' ')
    expect(select).toHaveBeenCalledWith('a')
    rerender(<ShopActiveListings listings={listings} onSelect={select} selected="a" />)
    await user.keyboard('{ArrowDown}')
    expect(select).toHaveBeenLastCalledWith('b')
  })

  it('keeps prices and expiry visible without inputs in the summary', () => {
    render(<ShopActiveListings listings={listings} />)
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.getByRole('group', { name: 'Active listings' })).toHaveTextContent('Expires Feb 28, 2028')
  })
})
