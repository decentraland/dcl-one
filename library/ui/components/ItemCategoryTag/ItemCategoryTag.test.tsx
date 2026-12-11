import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ItemCategoryTag } from './ItemCategoryTag'

describe('ItemCategoryTag', () => {
  it('shows the category name, with its glyph hidden from assistive technology', () => {
    render(<ItemCategoryTag label="Hair" icon={<svg data-testid="glyph" />} />)
    expect(screen.getByText('Hair')).toBeInTheDocument()
    expect(screen.getByTestId('glyph').parentElement).toHaveAttribute('aria-hidden', 'true')
  })

  it('draws no glyph without one', () => {
    const { container } = render(<ItemCategoryTag label="Hair" />)
    expect(container.querySelector('[aria-hidden]')).toBeNull()
  })
})
