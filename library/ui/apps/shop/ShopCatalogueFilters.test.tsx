import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ShopBrowseLayout } from './ShopBrowseLayout'
import { ShopCatalogueFilters } from './ShopCatalogueFilters'
import { ShopCategoryFilter as CategoryFilter } from './ShopCategoryFilter'

function filter(category: string) {
  return (
    <CategoryFilter
      category={category}
      subCategory={null}
      onCategory={() => undefined}
      onSub={() => undefined}
    />
  )
}

describe('CategoryFilter', () => {
  it('opens the group of a category with sub-categories, and closes it when the page moves to one without', () => {
    const view = render(filter('wearable'))
    expect(screen.getByRole('button', { name: 'Wearables' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    // Items going to All, or Creator switching to its collections: the open group closes.
    for (const category of ['all', '__collections']) {
      view.rerender(filter('wearable'))
      expect(screen.getByRole('button', { name: 'Wearables' })).toHaveAttribute(
        'aria-expanded',
        'true'
      )
      view.rerender(filter(category))
      expect(screen.getByRole('button', { name: 'Wearables' })).toHaveAttribute(
        'aria-expanded',
        'false'
      )
    }
    view.rerender(filter('emote'))
    expect(screen.getByRole('button', { name: 'Emotes' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Wearables' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })
})

describe('ShopBrowseLayout on a phone', () => {
  it('retains expanded filters while closing and reopening its sheet', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 900px)',
      addEventListener() {},
      removeEventListener() {}
    }))
    try {
      const layout = (open: boolean) => (
        <ShopBrowseLayout open={open} onClose={() => {}} sidebar={filter('all')}>
          Results
        </ShopBrowseLayout>
      )
      const { rerender } = render(layout(false))
      expect(screen.queryByRole('dialog')).toBeNull()
      rerender(layout(true))
      const wearables = screen.getByRole('button', { name: 'Wearables' })
      fireEvent.click(wearables)
      expect(wearables).toHaveAttribute('aria-expanded', 'true')
      rerender(layout(false))
      expect(screen.queryByRole('dialog')).toBeNull()
      rerender(layout(true))
      expect(screen.getByRole('button', { name: 'Wearables' })).toBe(wearables)
      expect(wearables).toHaveAttribute('aria-expanded', 'true')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('ShopCatalogueFilters price slider', () => {
  const noop = () => {}
  const filters = (priceMin: string, priceMax: string, onPriceMin: (value: string) => void, onPriceMax: (value: string) => void) => (
    <ShopCatalogueFilters
      category="all"
      subCategory={null}
      onCategory={noop}
      onSub={noop}
      priceMin={priceMin}
      priceMax={priceMax}
      onPriceMin={onPriceMin}
      onPriceMax={onPriceMax}
      rarities={[]}
      onToggleRarity={noop}
      status="all"
      onStatus={noop}
      smart={false}
      onSmart={noop}
    />
  )

  describe('when a handle is pulled past a typed bound that falls between two steps', () => {
    it.each([
      ['the minimum, up to a typed maximum', '', '11100', 'Minimum price slider', '180', '11100'],
      ['the minimum, up to a small typed maximum', '', '14', 'Minimum price slider', '180', '14'],
      ['the maximum, down to a typed minimum', '16', '', 'Maximum price slider', '0', '16']
    ] as const)('should commit %s exactly, not the nearest step', (_, priceMin, priceMax, slider, position, committed) => {
      const onBound = vi.fn()
      const minimum = slider.startsWith('Minimum')
      render(filters(priceMin, priceMax, minimum ? onBound : noop, minimum ? noop : onBound))
      const handle = screen.getByRole('slider', { name: slider })
      fireEvent.change(handle, { target: { value: position } })
      fireEvent.pointerUp(handle)
      expect(onBound).toHaveBeenLastCalledWith(committed)
    })
  })
})
