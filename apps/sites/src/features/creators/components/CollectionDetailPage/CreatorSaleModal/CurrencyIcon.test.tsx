// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CurrencyTips } from '@dcl/one-ui'
import { CurrencyIcon } from './CurrencyIcon'

afterEach(cleanup)

function hovered(icon: Element) {
  fireEvent.mouseEnter(icon)
  return screen.queryAllByRole('tooltip').map((tip) => tip.textContent)
}

describe('when a sale draws its currency icon under the Sites currency tips', () => {
  it('should name the Credits and Polygon MANA icons on hover', () => {
    const { container } = render(
      <CurrencyTips chains={{ polygon: 137 }}>
        <CurrencyIcon />
        <CurrencyIcon currency="mana" />
      </CurrencyTips>
    )
    const [credits, mana] = container.querySelectorAll('[data-sale-icon]')
    expect(hovered(credits!)).toEqual(['Credits'])
    fireEvent.mouseLeave(credits!)
    expect(hovered(mana!)).toEqual(['MANA on Polygon'])
  })

  it('should keep an illustration plain', () => {
    const { container } = render(
      <CurrencyTips>
        <CurrencyIcon size={48} tip={false} />
      </CurrencyTips>
    )
    expect(hovered(container.querySelector('[data-sale-icon]')!)).toEqual([])
  })
})
