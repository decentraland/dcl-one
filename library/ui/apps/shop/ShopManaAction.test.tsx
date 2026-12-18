import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Button } from '../../components/Button/Button'
import { fitsManaAction, ShopManaAction } from './ShopManaAction'

describe('ShopManaAction', () => {
  it("should name its button by the action and the amount, with the network's mark drawn between them", () => {
    render(
      <Button>
        <ShopManaAction action="Sell for" amount="2,500" network="polygon" />
      </Button>
    )
    const button = screen.getByRole('button', { name: 'Sell for 2,500 MANA' })
    expect(button.querySelector('svg')).toBeInTheDocument()
  })
})

describe('fitsManaAction', () => {
  it.each([
    ['50', true],
    ['1,234.56', true],
    ['12,345.67', false],
    ['0.000000000000000001', false]
  ])('should say whether %s fits on a button', (amount, fits) => {
    expect(fitsManaAction(amount)).toBe(fits)
  })
})
