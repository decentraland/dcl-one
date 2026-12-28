// The item panel (library/ui/apps/shop/ui/ShopItemPanel): its creator line keeps the ring when the picture fails.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShopItemPanel } from '@dcl/one-ui/apps/shop/ui'

const panel = (picture: string | null) => (
  <ShopItemPanel
    name="Golden Armor"
    rarity="epic"
    icon={null}
    price={{ kind: 'notForSale' }}
    creator={{ name: 'Aurora', picture, color: '#fff' }}
    onClose={vi.fn()}
  />
)

describe('the item panel’s creator', () => {
  afterEach(cleanup)

  it('shows their picture when it loads', () => {
    render(panel('https://example.com/face.png'))
    expect(
      screen
        .getByRole('complementary', { name: 'Golden Armor' })
        .querySelector('img[src="https://example.com/face.png"]')
    ).not.toBeNull()
  })

  it('keeps the empty ring, not a broken image, when the picture fails to load', () => {
    render(panel('https://example.com/unrendered.png'))
    const aside = screen.getByRole('complementary', { name: 'Golden Armor' })
    fireEvent.error(aside.querySelector('img[src="https://example.com/unrendered.png"]')!)
    expect(aside.querySelector('img[src="https://example.com/unrendered.png"]')).toBeNull()
    expect(aside.querySelector('span[aria-hidden="true"][class*="face"]')).not.toBeNull()
    expect(aside.textContent).toContain('By Aurora')
  })

  it('tries a new picture after one failed', () => {
    const { rerender } = render(panel('https://example.com/unrendered.png'))
    const aside = screen.getByRole('complementary', { name: 'Golden Armor' })
    fireEvent.error(aside.querySelector('img')!)
    rerender(panel('https://example.com/face.png'))
    expect(aside.querySelector('img[src="https://example.com/face.png"]')).not.toBeNull()
  })
})
