import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShopHeldCredits, ShopOwedCredits } from './ShopHeldCredits'

const held = (release: number | null) => (
  <ShopHeldCredits credits={12} purchaseCount={1} releasesAtSeconds={release}>
    12
  </ShopHeldCredits>
)

describe('ShopHeldCredits', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('should start at the current time when a reservation gains a release date', () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const view = render(held(null))
    fireEvent.focus(screen.getByRole('button'))
    expect(screen.getByRole('tooltip')).toHaveTextContent("can't say exactly when")

    vi.setSystemTime(130_000)
    view.rerender(held(160))
    expect(screen.getByRole('tooltip')).toHaveTextContent('0:30')
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByRole('tooltip')).toHaveTextContent('0:29')
  })

  it('should dismiss the help with Escape while its trigger retains focus', () => {
    render(held(null))
    const trigger = screen.getByRole('button')
    act(() => trigger.focus())
    expect(trigger).toHaveAccessibleDescription(/network confirms/)
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it.each([
    [-85, '101px'],
    [547, '0px']
  ])('should keep the help on the screen when it opens at %i px', (left, moved) => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left } as DOMRect)
    render(held(null))
    fireEvent.focus(screen.getByRole('button'))
    expect(screen.getByRole('tooltip').style.translate).toBe(moved)
  })

  it('should not say that nothing is needed when the wallet owes credits too', () => {
    render(
      <ShopHeldCredits credits={12} purchaseCount={1} releasesAtSeconds={null} owing>
        12
      </ShopHeldCredits>
    )
    fireEvent.focus(screen.getByRole('button'))
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('nothing you need to do')
  })
})

describe('ShopOwedCredits', () => {
  it('should say what the wallet has to add, and promise nothing back', () => {
    render(<ShopOwedCredits credits={15}>15</ShopOwedCredits>)
    fireEvent.focus(screen.getByRole('button', { name: '15 owed' }))
    const help = screen.getByRole('tooltip')
    expect(help).toHaveTextContent('15 Credits are owed')
    expect(help).toHaveTextContent('Add 15 more')
    expect(help).not.toHaveTextContent(/come back|nothing you need to do/)
  })

  it('should show nothing when nothing is owed', () => {
    const { container } = render(<ShopOwedCredits credits={0}>0</ShopOwedCredits>)
    expect(container).toBeEmptyDOMElement()
  })
})
