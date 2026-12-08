import { render, screen } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DateRangePickerMobile } from './DateRangePicker'

describe('DateRangePickerMobile', () => {
  const apply = vi.fn()
  const cancel = vi.fn()
  let user: UserEvent

  beforeEach(() => {
    apply.mockClear()
    cancel.mockClear()
    user = userEvent.setup()
    render(
      <DateRangePickerMobile
        value={{ start: '2026-10-06', end: '2026-10-10' }}
        locale="en-US"
        max="2026-10-26"
        onApply={apply}
        onCancel={cancel}
      />
    )
  })

  describe('when a new interval starts', () => {
    beforeEach(async () => {
      await user.click(screen.getByRole('button', { name: 'Tuesday, October 20, 2026' }))
    })

    it('should require a second endpoint and submit earlier dates first', async () => {
      expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
      await user.click(screen.getByRole('button', { name: 'Thursday, October 15, 2026' }))
      await user.click(screen.getByRole('button', { name: 'Apply' }))
      expect(apply).toHaveBeenCalledWith({ start: '2026-10-15', end: '2026-10-20' })
    })

    it('should not commit the draft when cancelled', async () => {
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(cancel).toHaveBeenCalledOnce()
      expect(apply).not.toHaveBeenCalled()
    })
  })

  describe('when days exceed the allowed range', () => {
    it('should disable those days and prevent navigation beyond the last month', () => {
      expect(screen.getByRole('button', { name: 'Tuesday, October 27, 2026' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Next month' })).toBeDisabled()
    })
  })
})
