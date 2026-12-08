import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { BountyPage } from './BountyPage'

describe('BountyPage', () => {
  it('keeps every asset entry, including repeated contracts and their individual dates', () => {
    render(<BountyPage />)
    const contracts = screen.getByRole('table', { name: 'Smart contracts in scope' })
    const websites = screen.getByRole('table', { name: 'Websites and applications in scope' })
    expect(within(contracts).getAllByRole('row')).toHaveLength(58)
    expect(within(websites).getAllByRole('row')).toHaveLength(22)
    const marketplace = within(contracts).getAllByRole('link', {
      name: 'https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f'
    })
    expect(marketplace).toHaveLength(5)
    const row = marketplace.at(-1)!.closest('tr')!
    expect(within(row).getByText('2026-04-21 22:12:05 UTC')).toBeInTheDocument()
    expect(
      within(websites).getByRole('link', { name: 'https://rpc-social-service-ea.decentraland.org' })
    ).toHaveAttribute('href', 'https://rpc-social-service-ea.decentraland.org')
  })

  it('shows the live program and updated website rewards', () => {
    render(<BountyPage />)
    expect(
      screen.getByRole('heading', { level: 1, name: 'Bug Bounty Program' })
    ).toBeInTheDocument()
    expect(screen.getByText('Live')).toBeInTheDocument()
    expect(screen.queryByText('Paused')).not.toBeInTheDocument()
    expect(screen.queryByText('Live Since')).not.toBeInTheDocument()
    expect(screen.queryByText('Last Updated')).not.toBeInTheDocument()
    expect(screen.queryByText(/snapshot/i)).not.toBeInTheDocument()
    expect(screen.getByText('Reward: $1,000–$3,000.')).toBeInTheDocument()
    expect(screen.getByText('Reward: $500–$1,000.')).toBeInTheDocument()
    expect(screen.getByText('Reward: $100–$500.')).toBeInTheDocument()
    expect(screen.getByText(/USD 500,000 cap and a USD 20,000 minimum/)).toHaveTextContent(
      '$5,000–$250,000'
    )
    expect(screen.getByRole('link', { name: 'security@decentraland.org' })).toHaveAttribute(
      'href',
      'mailto:security@decentraland.org'
    )
    expect(screen.queryByRole('button', { name: /submit/i })).not.toBeInTheDocument()
  })

  it('provides working section destinations and keyboard-accessible scrolling tables', () => {
    const { container } = render(<BountyPage />)
    for (const link of screen.getAllByRole('link')) {
      const href = link.getAttribute('href')!
      if (href.startsWith('#')) expect(container.querySelector(href), href).not.toBeNull()
      if (link.target === '_blank') expect(link.rel).toContain('noopener')
    }
    expect(screen.getAllByRole('region', { name: 'Assets in scope table' })).toHaveLength(2)
    for (const region of screen.getAllByRole('region', { name: 'Assets in scope table' })) {
      expect(region).toHaveAttribute('tabindex', '0')
    }
  })
})
