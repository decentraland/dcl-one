import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { CalendarDate } from './CalendarDate'

describe('CalendarDate', () => {
  describe('when it is today', () => {
    it('should be a button named by its label and reported as the current date', () => {
      render(<CalendarDate label="Today" today />)
      const day = screen.getByRole('button', { name: 'Today' })
      expect(day).toHaveAttribute('aria-current', 'date')
      expect(day).toHaveAttribute('data-type', 'today')
    })
  })

  describe('when it is another day', () => {
    it('should not claim the current date, and should call its handler when pressed', () => {
      const onClick = vi.fn()
      render(<CalendarDate label="Thu, Sep 10" onClick={onClick} />)
      const day = screen.getByRole('button', { name: 'Thu, Sep 10' })
      expect(day).not.toHaveAttribute('aria-current')
      expect(day).toHaveAttribute('data-type', 'day')
      fireEvent.click(day)
      expect(onClick).toHaveBeenCalledOnce()
    })
  })
})
