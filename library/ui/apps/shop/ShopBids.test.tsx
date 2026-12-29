import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ShopCardLinkProps } from '../../components/ShopCard/ShopCard'
import { ShopBidItem, ShopBidList, type ShopBidItemProps } from './ShopBids'

const Link = ({ href, ...props }: ShopCardLinkProps) => <a href={href} {...props} />
const list = (over: Partial<ShopBidItemProps> = {}) =>
  render(
    <ShopBidList label="Bids received" accountLabel="From">
      <ShopBidItem
        testId="bid"
        name="Glow Visor"
        detail="#12"
        image="/visor.png"
        rarity="epic"
        glyph="G"
        href="/shop/token/0xc0/1000"
        Link={Link}
        account="Bob"
        accountLabel="From"
        price="8"
        expires="in 5 days"
        actions={<button type="button">Archive</button>}
        {...over}
      />
    </ShopBidList>
  )

describe('ShopBidList', () => {
  it('should read as a table, with a name for every column', () => {
    list()
    const table = screen.getByRole('table', { name: 'Bids received' })
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Item',
      'From',
      'Offer',
      'Expires',
      'Actions'
    ])
    expect(within(screen.getByTestId('bid')).getAllByRole('cell')).toHaveLength(5)
  })
})

describe('ShopBidItem', () => {
  it('should show the item with its picture, its number and a link to it', () => {
    list()
    const row = screen.getByTestId('bid')
    expect(within(row).getByRole('link', { name: 'Glow Visor' })).toHaveAttribute('href', '/shop/token/0xc0/1000')
    expect(row).toHaveTextContent('#12')
    expect(row.querySelector('img')).toHaveAttribute('src', '/visor.png')
  })

  it('should hold the place of an item that is still being read, with no link', () => {
    list({ name: null, image: null })
    const row = screen.getByTestId('bid')
    expect(within(row).queryByRole('link')).not.toBeInTheDocument()
    expect(row).not.toHaveTextContent('G')
  })

  it('should draw the glyph of an item with no picture', () => {
    list({ image: null })
    expect(screen.getByTestId('bid')).toHaveTextContent(/^G/)
  })

  it('should say that a bid expired', () => {
    list({ expires: null })
    expect(within(screen.getByTestId('bid')).getAllByRole('cell')[3]).toHaveTextContent(/^Expired$/)
  })

  it('should show how a cancellation is going in a row of its own, across every column', () => {
    list({ status: 'Cancelling your bid…' })
    const [bid, status, ...others] = within(screen.getByTestId('bid')).getAllByRole('row')
    expect(others).toEqual([])
    expect(within(bid!).getAllByRole('cell')).toHaveLength(5)
    const cell = within(status!).getByRole('cell')
    expect(cell).toHaveTextContent('Cancelling your bid…')
    expect(cell).toHaveAttribute('aria-colspan', '5')
  })
})
