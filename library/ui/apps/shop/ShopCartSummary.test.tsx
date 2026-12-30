import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CurrencyTips } from '../../components/CurrencyTip/CurrencyTip'
import type { ManaWei, UsdCents } from '../../../shop/model/money'
import { ShopCartSummary } from './ShopCartSummary'

const credits = (charged: number, quoted = charged) => ({
  credits: { charged: charged as UsdCents, quoted: quoted as UsdCents }
})
const mana = (chainId: number, amount: bigint) => ({
  key: { chainId },
  total: { method: 'mana' as const, amount: amount as ManaWei }
})

describe('ShopCartSummary', () => {
  it('should count the items and say the total is not priced yet without a partition', () => {
    render(<ShopCartSummary partition={null} units={1} />)
    expect(screen.getByText('Total: 1 item')).toBeInTheDocument()
    expect(screen.getByLabelText('Total not priced yet')).toBeInTheDocument()
  })

  it('should read the credit total charged, with its unit, when it was quoted at less', () => {
    render(<ShopCartSummary partition={{ totals: credits(120, 115), groups: [] }} units={2} />)
    expect(screen.getByText('Total: 2 items')).toBeInTheDocument()
    expect(within(screen.getByTestId('total-credits')).getByText('12 Credits')).toBeInTheDocument()
    expect(screen.getByTestId('total-credits')).not.toHaveTextContent('priced')
    expect(screen.queryByLabelText('Total not priced yet')).toBeNull()
  })

  it('should sum MANA per chain and leave out a zero credit total', () => {
    const wei = 10n ** 18n
    render(
      <ShopCartSummary
        partition={{
          totals: credits(0),
          groups: [
            mana(137, wei),
            mana(137, 2n * wei),
            mana(1, wei),
            { key: { chainId: 137 }, total: { method: 'credits' } }
          ]
        }}
        units={4}
      />
    )
    expect(screen.queryByTestId('total-credits')).toBeNull()
    expect(screen.getByTestId('total-mana-137')).toHaveTextContent('3')
    expect(screen.getByTestId('total-mana-1')).toHaveTextContent('1')
    expect(screen.queryByLabelText('Total not priced yet')).toBeNull()
  })

  it.each([
    [137, 'Polygon'],
    [80002, 'Polygon Amoy'],
    [1, 'Ethereum']
  ])('should name the network of a MANA total on chain %i on hover and for screen readers, and not beside it', async (chainId, network) => {
    const { container } = render(
      <CurrencyTips>
        <ShopCartSummary partition={{ totals: credits(0), groups: [mana(chainId, 2n * 10n ** 18n)] }} units={1} />
      </CurrencyTips>
    )
    const total = screen.getByTestId(`total-mana-${chainId}`)
    expect(total.textContent).toBe(`2 MANA on ${network}`)
    expect(within(total).getByText(`on ${network}`).className).toMatch(/srOnly/)
    fireEvent.pointerEnter(container.querySelector('svg')!, { pointerType: 'mouse' })
    expect((await screen.findByRole('tooltip')).textContent).toBe(`MANA on ${network}`)
  })
})
