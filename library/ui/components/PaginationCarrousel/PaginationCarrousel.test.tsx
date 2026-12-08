import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { PaginationCarrousel } from './PaginationCarrousel'

const controls = {
  type: 'controls' as const,
  previousLabel: 'Previous',
  nextLabel: 'Next',
  onPrevious: () => {},
  onNext: () => {}
}

describe('PaginationCarrousel', () => {
  describe('when there is nothing to page through', () => {
    it.each([0, 1, -1, Number.NaN])('should render nothing for %s pages with either type', (count) => {
      const dots = render(<PaginationCarrousel type="dots" count={count} current={0} onSelect={() => {}} />)
      expect(dots.container).toBeEmptyDOMElement()
      const pill = render(<PaginationCarrousel {...controls} count={count} current={0} onSelect={() => {}} />)
      expect(pill.container).toBeEmptyDOMElement()
    })
  })

  describe('when the type is dots', () => {
    it('should render one dot per page and no arrows', () => {
      render(<PaginationCarrousel type="dots" count={3} current={1} onSelect={() => {}} />)
      const buttons = screen.getAllByRole('button')
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
        'Go to slide 1',
        'Go to slide 2',
        'Go to slide 3'
      ])
      expect(buttons.map((button) => button.getAttribute('aria-current'))).toEqual([null, 'true', null])
    })

    it('should ask for the page of the pressed dot', () => {
      const onSelect = vi.fn()
      render(<PaginationCarrousel type="dots" count={3} current={0} onSelect={onSelect} />)
      fireEvent.click(screen.getByRole('button', { name: 'Go to slide 3' }))
      expect(onSelect).toHaveBeenCalledWith(2)
    })

    it('should use the 24px-target dots and carry the caller class', () => {
      const { container } = render(
        <PaginationCarrousel type="dots" count={2} current={0} onSelect={() => {}} className="extra" />
      )
      expect(container.firstElementChild).toHaveAttribute('data-type', 'dots')
      expect(container.firstElementChild).toHaveClass('extra')
      expect(container.querySelector('[data-appearance="lobby"]')).not.toBeNull()
    })
  })

  describe('when the type is controls', () => {
    it('should put a named arrow on each side of the dots', () => {
      render(<PaginationCarrousel {...controls} count={3} current={1} onSelect={() => {}} />)
      expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
        'Previous',
        'Go to slide 1',
        'Go to slide 2',
        'Go to slide 3',
        'Next'
      ])
    })

    it('should call onPrevious and onNext, not onSelect, when an arrow is pressed', () => {
      const onPrevious = vi.fn()
      const onNext = vi.fn()
      const onSelect = vi.fn()
      render(
        <PaginationCarrousel
          {...controls}
          onPrevious={onPrevious}
          onNext={onNext}
          count={3}
          current={1}
          onSelect={onSelect}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
      fireEvent.click(screen.getByRole('button', { name: 'Next' }))
      expect(onPrevious).toHaveBeenCalledTimes(1)
      expect(onNext).toHaveBeenCalledTimes(1)
      expect(onSelect).not.toHaveBeenCalled()
    })

    it('should disable the previous arrow on the first page and the next arrow on the last', () => {
      const onPrevious = vi.fn()
      const { rerender } = render(
        <PaginationCarrousel {...controls} onPrevious={onPrevious} count={3} current={0} onSelect={() => {}} />
      )
      expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
      expect(onPrevious).not.toHaveBeenCalled()
      rerender(<PaginationCarrousel {...controls} count={3} current={2} onSelect={() => {}} />)
      expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    })

    it('should keep both arrows enabled at the ends when it loops', () => {
      render(<PaginationCarrousel {...controls} loop count={2} current={0} onSelect={() => {}} />)
      expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    })

    it('should disable the previous arrow and mark no dot when the current page is before the first', () => {
      render(<PaginationCarrousel {...controls} count={3} current={-1} onSelect={() => {}} />)
      expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
      expect(screen.queryByRole('button', { current: true })).not.toBeInTheDocument()
    })

    it('should hand the arrows to the caller refs', () => {
      const previousRef = createRef<HTMLButtonElement>()
      const nextRef = createRef<HTMLButtonElement>()
      render(
        <PaginationCarrousel
          {...controls}
          previousRef={previousRef}
          nextRef={nextRef}
          count={2}
          current={0}
          onSelect={() => {}}
        />
      )
      expect(previousRef.current).toBe(screen.getByRole('button', { name: 'Previous' }))
      expect(nextRef.current).toBe(screen.getByRole('button', { name: 'Next' }))
    })

    it('should name the dots as a group when given a label', () => {
      render(<PaginationCarrousel {...controls} label="Clips" count={2} current={0} onSelect={() => {}} />)
      expect(screen.getByRole('group', { name: 'Clips' })).toBeInTheDocument()
    })
  })
})
