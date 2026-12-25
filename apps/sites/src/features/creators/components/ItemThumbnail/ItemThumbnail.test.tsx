// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ItemThumbnail } from './ItemThumbnail'

describe('ItemThumbnail', () => {
  it('shows the artwork over the glow of its rarity', () => {
    render(<ItemThumbnail src="https://cdn.example/hat.png" rarity="epic" />)
    expect(screen.getByTestId('item-thumbnail-img')).toHaveAttribute('src', 'https://cdn.example/hat.png')
    expect(screen.getByTestId('item-thumbnail').querySelector('[data-rarity="epic"]')).toBeInTheDocument()
  })

  it('keeps the neutral field, and no artwork, when rarity and image are missing', () => {
    render(<ItemThumbnail />)
    expect(screen.getByTestId('item-thumbnail').querySelector('[data-rarity]')).not.toBeInTheDocument()
    expect(screen.queryByTestId('item-thumbnail-img')).not.toBeInTheDocument()
  })
})
