import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ShopNamesHero } from './ShopNamesHero'

const hero = (over: Partial<Parameters<typeof ShopNamesHero>[0]> = {}) =>
  render(<ShopNamesHero value="" onChange={vi.fn()} maxLength={15} canClaim={false} onClaim={vi.fn()} {...over} />)

describe('ShopNamesHero', () => {
  it("draws the visitor's body render, and Decentraland's default avatar without one", () => {
    const { container, unmount } = hero({ avatar: 'https://example.com/body.png' })
    expect(container.querySelector('img[src="https://example.com/body.png"]')).not.toBeNull()
    unmount()
    const fallback = hero()
    expect(fallback.container.querySelector('img[src*="default-avatar-body"]')).not.toBeNull()
  })

  it('falls back to the default avatar when the body render fails', () => {
    const { container } = hero({ avatar: 'https://example.com/broken.png' })
    fireEvent.error(container.querySelector('img[src="https://example.com/broken.png"]')!)
    expect(container.querySelector('img[src*="default-avatar-body"]')).not.toBeNull()
  })

  it('mirrors the NAME in the nametag and counts it', () => {
    hero({ value: 'Nacho' })
    expect(screen.getByTestId('names-nametag')).toHaveTextContent('Nacho')
    expect(screen.getByText('5/15')).toBeInTheDocument()
  })
})
