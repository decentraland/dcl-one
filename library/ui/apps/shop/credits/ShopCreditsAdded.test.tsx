import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ShopCreditsAdded } from './ShopCreditsAdded'

describe('ShopCreditsAdded', () => {
  it('should say how many Credits were added beside the picture of their pack', () => {
    render(<ShopCreditsAdded credits={1200} image="/pack-chest.webp" data-testid="added" />)
    expect(screen.getByTestId('added')).toHaveTextContent('1,200 Credits Added to your account')
    expect(screen.getByTestId('credits-card-art').querySelector('img')).toHaveAttribute('src', '/pack-chest.webp')
  })
})
