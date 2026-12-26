import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ShopCreditsAmount, ShopManaAmount } from './ShopCurrencyAmount'

describe('Shop currency amounts', () => {
  it('shows the full grouped number of credits and names the unit', () => {
    const view = render(<ShopCreditsAmount credits={1234} />)
    expect(screen.getByText('1,234')).toBeVisible()
    expect(screen.getByText('Credits')).toBeVisible()
    view.rerender(<ShopCreditsAmount credits={1} />)
    expect(screen.getByText('Credit')).toBeVisible()
  })

  it('rounds the displayed MANA up and preserves the exact amount in its title', () => {
    render(<ShopManaAmount wei={1001000000000000000n} chainId={137} />)
    expect(screen.getByTitle('1.001 MANA')).toHaveTextContent('1.01')
    expect(screen.getByText('MANA')).toBeVisible()
    expect(screen.getByText('MANA').className).not.toMatch(/hiddenUnit/)
  })

  it.each([
    ['MANA', <ShopManaAmount key="mana" wei={12n * 10n ** 18n} chainId={137} unit="hidden" />, '12 MANA'],
    ['Credits', <ShopCreditsAmount key="credits" credits={12} unit="hidden" />, '12 Credits']
  ])('keeps the %s unit for screen readers when it is hidden', (unit, amount, says) => {
    const { container } = render(amount)
    expect(container.textContent).toBe(says)
    expect(screen.getByText(unit).className).toMatch(/hiddenUnit/)
  })
})
