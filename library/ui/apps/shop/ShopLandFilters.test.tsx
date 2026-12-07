import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ShopLandFilters, type ShopLandFilterValues } from './ShopLandFilters'

const filters: ShopLandFilterValues = {
  status: 'all',
  category: 'land',
  minPrice: '',
  maxPrice: '',
  minEstateSize: '',
  maxEstateSize: '',
  adjacentToRoad: false,
  minDistanceToPlaza: '1',
  maxDistanceToPlaza: '10',
  rentalDays: []
}

describe('ShopLandFilters', () => {
  describe('when the price, the estate size and the plaza distance are shown', () => {
    // A class its stylesheet does not define renders no class at all, so each part is looked up by its own.
    it('should draw them with the classes their stylesheets define', () => {
      render(<ShopLandFilters filters={filters} onChange={() => undefined} rentalPeriods={[]} />)
      for (const name of ['Min price in MANA', 'Max price in MANA']) {
        const field = screen.getByRole('textbox', { name })
        expect(field.closest('.field')).not.toBeNull()
        expect(field.closest('.inputs')).not.toBeNull()
      }
      for (const name of ['Min estate size in parcels', 'Max estate size in parcels']) {
        expect(screen.getByRole('textbox', { name }).closest('.size')).not.toBeNull()
      }
      expect(screen.getByRole('slider', { name: 'Minimum price' }).closest('.slider')).not.toHaveAttribute('data-alone')
      expect(screen.getByRole('slider', { name: 'Minimum distance from a plaza' }).closest('.slider')).toHaveAttribute(
        'data-alone'
      )
    })
  })
})
