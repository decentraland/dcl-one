import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ShopContractLink } from './ShopContractLink'

describe('ShopContractLink', () => {
  it('should name the contract and open its address in a new tab, saying so', () => {
    render(<ShopContractLink name="Decentraland Marketplace" href="https://example.com/address/0xabc" testId="contract" />)
    const link = screen.getByRole('link', { name: 'Decentraland Marketplace (opens in a new tab)' })
    expect(link).toHaveAttribute('href', 'https://example.com/address/0xabc')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(link).toHaveTextContent('Decentraland Marketplace')
    expect(link).toHaveAttribute('data-testid', 'contract')
  })

  it('should keep the last character of its name whole beside the mark', () => {
    render(<ShopContractLink name="Hats 🎩" href="https://example.com/address/0xabc" testId="contract" />)
    expect(screen.getByTestId('contract')).toHaveTextContent('Hats 🎩')
    expect(screen.getByText('🎩')).toContainElement(screen.getByTestId('contract').querySelector('svg'))
  })

  it('should name it without a link when the network has no explorer', () => {
    render(<ShopContractLink name="Decentraland Marketplace" href={null} testId="contract" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByTestId('contract')).toHaveTextContent('Decentraland Marketplace')
  })
})
