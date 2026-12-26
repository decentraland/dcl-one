import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ShopLandTabs, ShopNoOwnedLand, ShopOwnedLands, ShopRentedLands, type ShopRentedLand } from './ShopMyLand'

const STEPS = [
  { title: 'Get creative with the Creator Hub', detail: 'Easily create simpler scenes.', href: '/download/creator-hub' },
  { title: 'Build more complex scenes with our SDK', detail: 'Ideal if you have some technical background.', href: 'https://docs.example.org', external: true }
]
const BROWSE = { href: '/shop/lands?onlyOnRent=true' }

const land = (over: Partial<ShopRentedLand> = {}): ShopRentedLand => ({
  id: 'one',
  name: 'Parcel 12,-4',
  href: '/shop/token/0xland/1',
  end: 'Dec 31, 2026',
  endShort: 'Dec 31',
  days: 7,
  mana: '14',
  transactionHref: 'https://explorer.example.org/tx/0x7',
  ...over
})

describe('ShopLandTabs', () => {
  it('should name the panel after the chosen pill, and tell which one is pressed', () => {
    const onTab = vi.fn()
    render(
      <ShopLandTabs tab="owned" onTab={onTab} onOpenFilters={() => {}}>
        content
      </ShopLandTabs>
    )
    expect(screen.getByRole('heading', { level: 2, name: 'LAND' })).toBeTruthy()
    expect(within(screen.getByRole('tabpanel', { name: 'My LANDs' })).getByText('content')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'My LANDs' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: 'Rented' }))
    expect(onTab).toHaveBeenCalledWith('rented')
  })

  it('should open the sections from its heading', () => {
    const onOpenFilters = vi.fn()
    render(
      <ShopLandTabs tab="owned" onTab={() => {}} onOpenFilters={onOpenFilters}>
        content
      </ShopLandTabs>
    )
    fireEvent.click(screen.getByTestId('open-filters'))
    expect(onOpenFilters).toHaveBeenCalledTimes(1)
  })
})

describe('ShopOwnedLands', () => {
  it('should offer the next ones while there are more, and wait while they load', () => {
    const onLoadMore = vi.fn()
    const view = render(
      <ShopOwnedLands hasMore loadingMore={false} onLoadMore={onLoadMore}>
        <p>card</p>
      </ShopOwnedLands>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
    view.rerender(
      <ShopOwnedLands hasMore loadingMore onLoadMore={onLoadMore}>
        <p>card</p>
      </ShopOwnedLands>
    )
    expect(screen.getByRole('button', { name: 'Loading…' })).toBeDisabled()
    expect(screen.getByTestId('grid')).toHaveAttribute('aria-busy', 'true')
    view.rerender(
      <ShopOwnedLands hasMore={false} loadingMore={false} onLoadMore={onLoadMore}>
        <p>card</p>
      </ShopOwnedLands>
    )
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('should send an account with none to the LAND for sale', () => {
    render(<ShopNoOwnedLand browse={{ href: '/shop/lands' }} />)
    expect(screen.getByRole('heading', { name: 'You don’t own any LAND yet' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'See LAND for sale' })).toHaveAttribute('href', '/shop/lands')
  })
})

describe('ShopRentedLands', () => {
  it("should say how long a LAND is rented for and its cost, with its page, its transaction and what to do with it", () => {
    render(<ShopRentedLands active={[land()]} ended={[]} steps={STEPS} browse={BROWSE} />)
    const card = within(screen.getByTestId('rented-land'))
    expect(card.getByRole('link', { name: 'Parcel 12,-4' })).toHaveAttribute('href', '/shop/token/0xland/1')
    expect(card.getByText('Rented until Dec 31, 2026 · 7 days · 14 MANA')).toBeTruthy()
    expect(card.getByRole('link', { name: 'View transaction' })).toHaveAttribute('target', '_blank')
    expect(card.getByText('Awesome! You rented Parcel 12,-4 until Dec 31. Here is what you can do with it:')).toBeTruthy()
    expect(card.getByRole('link', { name: /Creator Hub/ })).not.toHaveAttribute('target')
    expect(card.getByRole('link', { name: /our SDK/ })).toHaveAttribute('target', '_blank')
    expect(screen.queryByRole('heading', { name: 'Past rentals' })).toBeNull()
  })

  it('should leave out a cost and a transaction it was not given', () => {
    render(<ShopRentedLands active={[land({ days: 1, mana: undefined, transactionHref: undefined })]} ended={[]} steps={STEPS} browse={BROWSE} />)
    expect(screen.getByText('Rented until Dec 31, 2026 · 1 day')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'View transaction' })).toBeNull()
  })

  it('should list the steps once, on the first LAND, and what ended under its own heading', () => {
    render(
      <ShopRentedLands
        active={[land(), land({ id: 'two', name: 'Corner Lot' })]}
        ended={[land({ id: 'old', name: 'Old Lot', end: 'Mar 3, 2026', transactionHref: undefined })]}
        steps={STEPS}
        browse={BROWSE}
      />
    )
    expect(screen.getAllByRole('link', { name: /Creator Hub/ })).toHaveLength(1)
    expect(within(screen.getByRole('list', { name: 'Rented LAND' })).getAllByTestId('rented-land')).toHaveLength(2)
    const past = within(screen.getByRole('region', { name: 'Past rentals' }))
    expect(past.getByText('Rental ended on Mar 3, 2026 · 7 days · 14 MANA')).toBeTruthy()
    expect(past.queryByRole('link', { name: /Creator Hub/ })).toBeNull()
  })

  it('should list the steps on the first LAND it can build on, and on none when others operate them all', () => {
    const theirs = land({ id: 'theirs', name: 'Their Lot', operatedByOther: true })
    const view = render(<ShopRentedLands active={[theirs, land()]} ended={[]} steps={STEPS} browse={BROWSE} />)
    const [first, second] = screen.getAllByTestId('rented-land')
    expect(within(first!).queryByRole('link', { name: /Creator Hub/ })).toBeNull()
    expect(within(second!).getByRole('link', { name: /Creator Hub/ })).toBeTruthy()
    view.rerender(<ShopRentedLands active={[theirs]} ended={[]} steps={STEPS} browse={BROWSE} />)
    expect(screen.getByText('Rented until Dec 31, 2026 · 7 days · 14 MANA')).toBeTruthy()
    expect(screen.queryByText(/Here is what you can do with it/)).toBeNull()
  })

  it('should send an account that never rented to the LAND for rent', () => {
    render(<ShopRentedLands active={[]} ended={[]} steps={STEPS} browse={BROWSE} />)
    expect(screen.getByRole('heading', { name: 'You haven’t rented any LAND yet' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'See LAND for rent' })).toHaveAttribute('href', '/shop/lands?onlyOnRent=true')
    expect(screen.queryByTestId('rented-land')).toBeNull()
  })
})
