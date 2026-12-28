import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ShopManaLine, ShopManaText } from './ShopManaText'

const marks = (container: HTMLElement) => [...container.querySelectorAll('svg')].map((mark) => mark.getAttribute('data-network'))

describe('ShopManaText', () => {
  it('should name MANA after the mark of the network it is paid on', () => {
    const { container } = render(<ShopManaText network="polygon" />)
    expect(container).toHaveTextContent(/^MANA$/)
    expect(marks(container)).toEqual(['polygon'])
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('should put the amount between the mark and the name', () => {
    const { container } = render(<ShopManaText network="ethereum" amount="1,250.5" />)
    expect(container).toHaveTextContent(/^1,250\.5 MANA$/)
    expect(marks(container)).toEqual(['ethereum'])
  })

  it('should show the amount alone once the sentence named MANA', () => {
    const { container } = render(<ShopManaText network="polygon" amount="120" unit="hidden" />)
    expect(container).toHaveTextContent(/^120$/)
  })
})

describe('ShopManaLine', () => {
  it('should mark only the first MANA a line names, and keep its words', () => {
    const line = 'Bids are paid in MANA. Accepting one sends the MANA to you.'
    const { container } = render(<p><ShopManaLine network="polygon">{line}</ShopManaLine></p>)
    expect(container).toHaveTextContent(line)
    expect(marks(container)).toEqual(['polygon'])
  })

  it('should leave a line that names no MANA as it is', () => {
    const { container } = render(<p><ShopManaLine network="ethereum">Credits do not expire.</ShopManaLine></p>)
    expect(container).toHaveTextContent('Credits do not expire.')
    expect(marks(container)).toEqual([])
  })
})
