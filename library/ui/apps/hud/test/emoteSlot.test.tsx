import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { EmoteSlot } from '../features/emotes/EmoteSlot'

// Where a slot draws its number, relative to the centre of the slot's box (which is the card's).
function numberOffset(rotate: number, wheel: boolean): { dx: number; dy: number } {
  const { container } = render(<EmoteSlot number={3} width={134} rotate={rotate} wheel={wheel} />)
  const box = container.firstElementChild as HTMLElement
  const num = box.querySelector('span') as HTMLElement
  return {
    dx: parseFloat(num.style.left) - parseFloat(box.style.width) / 2,
    dy: parseFloat(num.style.top) - parseFloat(box.style.height) / 2
  }
}

describe('EmoteSlot number', () => {
  describe.each([false, true])('when wheel is %s', (wheel) => {
    const upright = numberOffset(0, wheel)

    it('sits straight below the card centre when the card is upright', () => {
      expect(upright.dx).toBeCloseTo(0, 6)
      expect(upright.dy).toBeGreaterThan(0)
    })

    it.each([72, 144, -72, -144])('turns with a card tilted by %i° about its centre', (rotate) => {
      const rad = (rotate * Math.PI) / 180
      const { dx, dy } = numberOffset(rotate, wheel)
      // clockwise, as SVG and CSS rotate
      expect(dx).toBeCloseTo(-Math.sin(rad) * upright.dy, 6)
      expect(dy).toBeCloseTo(Math.cos(rad) * upright.dy, 6)
    })
  })

  it('sets its own line height, so its centring holds whatever font renders it', () => {
    const { container } = render(<EmoteSlot number={3} width={134} rotate={72} wheel />)
    expect((container.querySelector('span') as HTMLElement).style.lineHeight).toBe('1.22')
  })
})
