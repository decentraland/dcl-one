import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { NAME_PRICE_SLIDER_MAX, ShopNamesFilters, namePriceAt, namePricePosition } from './ShopNamesFilters'

const HREFS = { wearables: '/w', emotes: '/e', lands: '/l' }

function filters(over: Partial<Parameters<typeof ShopNamesFilters>[0]> = {}) {
  const onPrice = vi.fn()
  const onOnSale = vi.fn()
  render(
    <ShopNamesFilters
      hrefs={HREFS}
      minPrice=""
      maxPrice=""
      onPrice={onPrice}
      priceProblem={({ minPrice }) => (minPrice === 'x' ? 'Enter a MANA amount.' : null)}
      onSale
      onOnSale={onOnSale}
      {...over}
    />
  )
  return { onPrice, onOnSale }
}

describe('the NAMEs price slider scale', () => {
  it('puts 10,000 MANA at the middle of the track and 4,000,000 at its end', () => {
    expect(namePriceAt(0)).toBe(0)
    expect(namePriceAt(90)).toBe(10_000)
    expect(namePriceAt(180)).toBe(NAME_PRICE_SLIDER_MAX)
  })

  it('maps every position back to itself through its price', () => {
    for (let position = 0; position <= 180; position++) expect(namePricePosition(namePriceAt(position))).toBe(position)
  })
})

describe('ShopNamesFilters', () => {
  it('checks NAMEs and links the other categories', () => {
    filters()
    expect(screen.getByText('NAMEs').closest('[aria-current]')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Wearables' })).toHaveAttribute('href', '/w')
    expect(screen.getByRole('link', { name: 'Emotes' })).toHaveAttribute('href', '/e')
    expect(screen.getByRole('link', { name: 'Lands' })).toHaveAttribute('href', '/l')
  })

  it('applies the typed range on Enter, normalized, and holds back one the page refuses', () => {
    const { onPrice } = filters({ normalizePrice: (r) => ({ minPrice: r.minPrice.trim(), maxPrice: r.maxPrice.trim() }) })
    const form = screen.getByRole('form', { name: 'Price in MANA' })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Minimum price in MANA' }), { target: { value: 'x' } })
    fireEvent.submit(form)
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a MANA amount.')
    expect(onPrice).not.toHaveBeenCalled()
    fireEvent.change(within(form).getByRole('textbox', { name: 'Minimum price in MANA' }), { target: { value: ' 5 ' } })
    fireEvent.submit(form)
    expect(onPrice).toHaveBeenCalledWith({ minPrice: '5', maxPrice: '' })
  })

  it('switches On Sale off', () => {
    const { onOnSale } = filters()
    fireEvent.click(screen.getByRole('switch', { name: 'Only NAMEs on sale' }))
    expect(onOnSale).toHaveBeenCalledWith(false)
  })
})
