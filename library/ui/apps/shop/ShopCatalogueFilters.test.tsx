import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { ShopBrowseLayout } from './ShopBrowseLayout'
import { ShopCatalogueFilters } from './ShopCatalogueFilters'
import { ShopCategoryButton, ShopCategoryFilter as CategoryFilter } from './ShopCategoryFilter'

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

describe('CategoryFilter with a group picked', () => {
  it('keeps the group open while its header drops it, and lists the rows it is given after the categories', () => {
    const onSub = vi.fn()
    const onCategory = vi.fn()
    render(
      <CategoryFilter category="wearable" subCategory="Head" onCategory={onCategory} onSub={onSub}>
        <ShopCategoryButton label="Bids" selected={false} onClick={() => undefined} />
      </CategoryFilter>
    )
    const head = screen.getByRole('button', { name: 'Head' })
    expect(head).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Wearables' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(head)
    expect(onSub).toHaveBeenCalledWith(null)
    expect(head).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Accessories' })).toHaveAttribute('aria-expanded', 'true')
    const rows = within(screen.getByTestId('category-filter'))
      .getAllByRole('button')
      .map((row) => row.textContent)
    expect(rows.at(-1)).toBe('Bids')
    expect(rows.indexOf('NAMEs')).toBe(rows.length - 2)
  })

  it('drops only the sub-category when the browsed category is pressed with one picked', () => {
    const onSub = vi.fn()
    const onCategory = vi.fn()
    render(<CategoryFilter category="wearable" subCategory="Hat" onCategory={onCategory} onSub={onSub} />)
    fireEvent.click(screen.getByRole('button', { name: 'Wearables' }))
    expect(onSub).toHaveBeenCalledWith(null)
    expect(onCategory).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(onCategory).toHaveBeenCalledWith('emote')
  })
})

describe('ShopBrowseLayout on a phone', () => {
  it('keeps its filters mounted, groups open, while closing and reopening its sheet', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 900px)',
      addEventListener() {},
      removeEventListener() {}
    }))
    try {
      const layout = (open: boolean) => (
        <ShopBrowseLayout open={open} onClose={() => {}} sidebar={filter('wearable')}>
          Results
        </ShopBrowseLayout>
      )
      const { rerender } = render(layout(false))
      expect(screen.queryByRole('dialog')).toBeNull()
      rerender(layout(true))
      const head = screen.getByRole('button', { name: 'Head' })
      expect(head).toHaveAttribute('aria-expanded', 'true')
      rerender(layout(false))
      expect(screen.queryByRole('dialog')).toBeNull()
      rerender(layout(true))
      expect(screen.getByRole('button', { name: 'Head' })).toBe(head)
      expect(head).toHaveAttribute('aria-expanded', 'true')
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

  describe('when the typed minimum is above the typed maximum', () => {
    it('should say so under the fields, which it marks invalid', () => {
      render(filters('50', '10', noop, noop))
      expect(screen.getByRole('alert').textContent).toBe('The minimum is above the maximum.')
      expect(screen.getByRole('spinbutton', { name: 'Maximum price in Credits' }).getAttribute('aria-invalid')).toBe('true')
    })
  })

  describe('when a maximum is typed digit by digit over a minimum', () => {
    function Typed() {
      const [priceMin, setPriceMin] = useState('50')
      const [priceMax, setPriceMax] = useState('')
      return filters(priceMin, priceMax, setPriceMin, setPriceMax)
    }
    const type = (field: HTMLElement, text: string) => {
      for (let n = 1; n <= text.length; n++) fireEvent.change(field, { target: { value: text.slice(0, n) } })
    }

    it('should say nothing while it passes through amounts under the minimum, nor after it ends above it', () => {
      render(<Typed />)
      const field = screen.getByRole('spinbutton', { name: 'Maximum price in Credits' })
      type(field, '100')
      expect(screen.queryByRole('alert')).toBeNull()
      fireEvent.keyDown(field, { key: 'Enter' })
      fireEvent.blur(field)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(field.getAttribute('aria-invalid')).toBeNull()
    })

    it.each([
      ['a blur', (field: HTMLElement) => fireEvent.blur(field)],
      ['an Enter', (field: HTMLElement) => fireEvent.keyDown(field, { key: 'Enter' })]
    ] as const)('should say an amount under the minimum is one only after %s', (_, settle) => {
      render(<Typed />)
      const field = screen.getByRole('spinbutton', { name: 'Maximum price in Credits' })
      type(field, '10')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(field.getAttribute('aria-invalid')).toBeNull()
      settle(field)
      expect(screen.getByRole('alert').textContent).toBe('The minimum is above the maximum.')
      expect(field.getAttribute('aria-invalid')).toBe('true')
    })
  })

  describe('when a handle drags an inverted pair back into order', () => {
    it('should clear the message while it is dragged, before its release', () => {
      render(filters('500', '100', noop, noop))
      expect(screen.getByRole('alert').textContent).toBe('The minimum is above the maximum.')
      fireEvent.change(screen.getByRole('slider', { name: 'Maximum price slider' }), { target: { value: '0' } })
      expect(screen.getByRole('spinbutton', { name: 'Maximum price in Credits' })).toHaveProperty('value', '500')
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe.each([
    ['in order', '10', '50'],
    ['equal', '10', '10'],
    ['open above', '50', ''],
    ['open below', '', '10']
  ] as const)('when the typed bounds are %s', (_, priceMin, priceMax) => {
    it('should say nothing', () => {
      render(filters(priceMin, priceMax, noop, noop))
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })
})
