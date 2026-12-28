import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DateRangeDropdown, DateRangePicker, DateRangePickerMobile, formatDateRange } from './DateRangePicker'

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

describe('DateRangePicker', () => {
  describe('when the range ends in the first month that has selectable days', () => {
    it('should open on that month and the next instead of the disabled month before it', () => {
      render(
        <DateRangePicker
          value={{ start: '2026-10-06', end: '2026-10-10' }}
          locale="en-US"
          min="2026-10-05"
          onApply={vi.fn()}
          onCancel={vi.fn()}
        />
      )
      expect(screen.getAllByText(/^[A-Z][a-z]+ 2026$/).map((heading) => heading.textContent)).toEqual(['October 2026', 'November 2026'])
    })
  })

  describe('when the range ends after the last selectable day', () => {
    it('should open the compact calendar on the month of the last selectable day', () => {
      render(
        <DateRangePickerMobile
          value={{ start: '2026-11-02', end: '2026-11-06' }}
          locale="en-US"
          max="2026-10-26"
          onApply={vi.fn()}
          onCancel={vi.fn()}
        />
      )
      expect(screen.getByText(/^[A-Z][a-z]+ 2026$/)).toHaveTextContent('October 2026')
      expect(screen.getByRole('button', { name: 'Monday, October 26, 2026' })).toHaveAttribute('tabindex', '0')
    })
  })

  describe('when the value spans far ahead and openOn names an earlier day', () => {
    it('should open on that day and its month instead of the end of the value', () => {
      render(
        <DateRangePicker
          value={{ start: '2026-10-06', end: '2027-10-06' }}
          openOn="2026-10-06"
          locale="en-US"
          min="2026-10-06"
          max="2027-10-06"
          onApply={vi.fn()}
          onCancel={vi.fn()}
        />
      )
      expect(screen.getAllByText(/^[A-Z][a-z]+ 202[67]$/).map((heading) => heading.textContent)).toEqual(['October 2026', 'November 2026'])
      expect(screen.getByRole('button', { name: 'Tuesday, October 6, 2026' })).toHaveAttribute('tabindex', '0')
    })
  })

  describe('when openOn is not given', () => {
    it('should open on the end of the value', () => {
      render(
        <DateRangePicker
          value={{ start: '2026-10-06', end: '2027-10-06' }}
          locale="en-US"
          min="2026-10-06"
          max="2027-10-06"
          onApply={vi.fn()}
          onCancel={vi.fn()}
        />
      )
      expect(screen.getAllByText(/^[A-Z][a-z]+ 202[67]$/).map((heading) => heading.textContent)).toEqual(['September 2027', 'October 2027'])
    })
  })

  describe('when a day has the keyboard focus', () => {
    let user: UserEvent
    const apply = vi.fn()

    beforeEach(async () => {
      apply.mockClear()
      user = userEvent.setup()
      render(
        <DateRangePicker
          value={{ start: '2026-10-06', end: '2026-10-14' }}
          locale="en-US"
          min="2026-07-01"
          max="2026-10-26"
          onApply={apply}
          onCancel={vi.fn()}
        />
      )
      // Wednesday, the end of the range, is the calendar's only Tab stop.
      act(() => screen.getByRole('button', { name: 'Previous month' }).focus())
      await user.tab()
    })

    const focused = () => document.activeElement?.getAttribute('aria-label')

    it('should keep one Tab stop, on the end of the range', () => {
      expect(focused()).toBe('Wednesday, October 14, 2026')
      expect(document.querySelectorAll('[data-date][tabindex="0"]')).toHaveLength(1)
    })

    it.each([
      ['{ArrowLeft}', 'Tuesday, October 13, 2026'],
      ['{ArrowRight}', 'Thursday, October 15, 2026'],
      ['{ArrowUp}', 'Wednesday, October 7, 2026'],
      ['{ArrowDown}', 'Wednesday, October 21, 2026'],
      ['{Home}', 'Monday, October 12, 2026'],
      ['{End}', 'Sunday, October 18, 2026'],
      ['{PageUp}', 'Monday, September 14, 2026']
    ])('should move the focus with %s', async (keys, day) => {
      await user.keyboard(keys)
      expect(focused()).toBe(day)
    })

    it.each([
      ['ArrowLeft', { altKey: true }],
      ['ArrowRight', { ctrlKey: true }],
      ['PageUp', { metaKey: true }]
    ] as const)('should leave modified %s to the browser', (key, modifiers) => {
      const day = screen.getByRole('button', { name: 'Wednesday, October 14, 2026' })
      expect(fireEvent.keyDown(day, { key, ...modifiers })).toBe(true)
      expect(day).toHaveFocus()
    })

    it('should show the month the focus moves into', async () => {
      await user.keyboard('{PageUp}{PageUp}')
      expect(focused()).toBe('Friday, August 14, 2026')
      expect(screen.getAllByText(/^[A-Z][a-z]+ 2026$/).map((heading) => heading.textContent)).toEqual(['August 2026', 'September 2026'])
      await user.keyboard('{PageDown}{PageDown}')
      expect(focused()).toBe('Wednesday, October 14, 2026')
      expect(screen.getAllByText(/^[A-Z][a-z]+ 2026$/).map((heading) => heading.textContent)).toEqual(['September 2026', 'October 2026'])
    })

    it('should stop at the first and the last selectable day', async () => {
      await user.keyboard('{Shift>}{PageDown}{/Shift}')
      expect(focused()).toBe('Monday, October 26, 2026')
      await user.keyboard('{Shift>}{PageUp}{PageUp}{/Shift}')
      expect(focused()).toBe('Wednesday, July 1, 2026')
    })

    it('should leave the focus on a month button pressed after a key that leads past the last day', async () => {
      await user.keyboard('{Shift>}{PageDown}{/Shift}{ArrowRight}')
      expect(focused()).toBe('Monday, October 26, 2026')
      await user.click(screen.getByRole('button', { name: 'Previous month' }))
      expect(focused()).toBe('Previous month')
      const previous = screen.getByRole('button', { name: 'Previous month' })
      await user.click(previous)
      expect(previous).toBeDisabled()
      expect(focused()).toBe('Monday, August 31, 2026')
    })

    it('should expose each month as a grid of weeks named by its month and described by its keys', () => {
      const grids = screen.getAllByRole('grid')
      expect(grids).toHaveLength(2)
      expect(grids[0]).toHaveAccessibleName('September 2026')
      const october = grids[1]!
      expect(october).toHaveAccessibleName('October 2026')
      expect(october).toHaveAccessibleDescription(/Arrow keys move between days.*years with Shift/)
      const rows = within(october).getAllByRole('row')
      // October 2026 starts on a Thursday: a header row and five weeks.
      expect(rows).toHaveLength(6)
      expect(within(rows[0]!).getAllByRole('columnheader').map((header) => header.getAttribute('aria-label'))).toEqual(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'])
      expect(within(rows[1]!).getAllByRole('gridcell')).toHaveLength(7)
      expect(within(rows[1]!).getAllByRole('gridcell')[3]).toContainElement(screen.getByRole('button', { name: 'Thursday, October 1, 2026' }))
      expect(within(october).getAllByRole('gridcell').filter((cell) => cell.querySelector('[data-date]'))).toHaveLength(31)
    })

    it('should pick the focused days with Enter and Space', async () => {
      await user.keyboard('{ArrowLeft}{Enter}{ArrowDown} ')
      await user.click(screen.getByRole('button', { name: 'Apply' }))
      expect(apply).toHaveBeenCalledWith({ start: '2026-10-13', end: '2026-10-20' })
    })
  })

  describe('when the footer actions render', () => {
    it('should size Cancel and Apply as the mobile medium Button in the compact picker and keep the desktop small one otherwise', () => {
      const props = { value: { start: '2026-10-06', end: '2026-10-10' }, locale: 'en-US', onApply: vi.fn(), onCancel: vi.fn() }
      const compact = render(<DateRangePickerMobile {...props} />)
      for (const name of ['Cancel', 'Apply']) {
        const button = within(compact.container).getByRole('button', { name })
        expect([button.dataset.size, button.dataset.viewport]).toEqual(['md', 'mobile'])
      }
      const wide = render(<DateRangePicker {...props} />)
      for (const name of ['Cancel', 'Apply']) {
        const button = within(wide.container).getByRole('button', { name })
        expect([button.dataset.size, button.dataset.viewport]).toEqual(['sm', 'desktop'])
      }
    })
  })

  describe('when a compact picker with presets widens', () => {
    it('should show the calendar and Apply beside the presets', () => {
      const props = {
        value: { start: '2026-10-06', end: '2026-10-10' },
        locale: 'en-US',
        presets: [{ id: 'week', label: 'Last 7 days', range: { start: '2026-10-04', end: '2026-10-10' } }],
        onApply: vi.fn(),
        onCancel: vi.fn()
      }
      const { rerender } = render(<DateRangePicker {...props} compact />)
      expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()
      rerender(<DateRangePicker {...props} compact={false} />)
      expect(screen.getByRole('button', { name: 'Last 7 days' })).toBeInTheDocument()
      expect(screen.getAllByRole('grid')).toHaveLength(2)
      expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument()
    })
  })

  describe('when a wide picker with presets narrows', () => {
    const props = {
      value: { start: '2026-10-20', end: '2026-10-26' },
      locale: 'en-US',
      max: '2026-10-26',
      presets: [{ id: 'week', label: 'Last 7 days', range: { start: '2026-10-20', end: '2026-10-26' } }],
      onApply: vi.fn(),
      onCancel: vi.fn()
    }

    it('should keep the calendar on the focused day of its second month, with the focus on it', () => {
      const { rerender } = render(<DateRangePicker {...props} />)
      act(() => screen.getByRole('button', { name: 'Monday, October 26, 2026' }).focus())
      rerender(<DateRangePicker {...props} compact />)
      expect(screen.getAllByRole('grid')).toHaveLength(1)
      expect(document.activeElement).toHaveAccessibleName('Monday, October 26, 2026')
      expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument()
    })

    it('should keep the calendar while the focus is on its buttons, and leave it there', () => {
      const { rerender } = render(<DateRangePicker {...props} />)
      const cancel = screen.getByRole('button', { name: 'Cancel' })
      act(() => cancel.focus())
      rerender(<DateRangePicker {...props} compact />)
      expect(screen.getAllByRole('grid')).toHaveLength(1)
      expect(cancel).toHaveFocus()
      expect(screen.getByRole('grid')).toHaveAccessibleName('October 2026')
    })

    it('should give the focus to the active day when it widens while Custom has it', () => {
      const { rerender } = render(<DateRangePicker {...props} compact />)
      act(() => screen.getByRole('button', { name: 'Custom' }).focus())
      rerender(<DateRangePicker {...props} />)
      expect(screen.queryByRole('button', { name: 'Custom' })).toBeNull()
      expect(document.activeElement).toHaveAccessibleName('Monday, October 26, 2026')
    })

    it('should leave a focused preset where it is when it widens', () => {
      const { rerender } = render(<DateRangePicker {...props} compact />)
      const preset = screen.getByRole('button', { name: 'Last 7 days' })
      act(() => preset.focus())
      rerender(<DateRangePicker {...props} />)
      expect(preset).toHaveFocus()
    })

    it('should keep the focused preset on narrowing even after opening Custom', async () => {
      const user = userEvent.setup()
      const { rerender } = render(<DateRangePicker {...props} compact />)
      await user.click(screen.getByRole('button', { name: 'Custom' }))
      rerender(<DateRangePicker {...props} />)
      const preset = screen.getByRole('button', { name: 'Last 7 days' })
      act(() => preset.focus())
      rerender(<DateRangePicker {...props} compact />)
      expect(preset).toHaveFocus()
      expect(screen.queryByRole('grid')).toBeNull()
    })

    it('should keep the focused day after paging away from the selected month and narrowing', async () => {
      const user = userEvent.setup()
      const { rerender } = render(<DateRangePicker {...props} />)
      await user.click(screen.getByRole('button', { name: 'Previous month' }))
      await user.tab()
      expect(document.activeElement).toHaveAccessibleName('Wednesday, September 30, 2026')
      rerender(<DateRangePicker {...props} compact />)
      expect(document.activeElement).toHaveAccessibleName('Wednesday, September 30, 2026')
      expect(screen.getAllByRole('grid')).toHaveLength(1)
    })

    it('should show the presets alone when the focus is not in the calendar', () => {
      const { rerender } = render(<DateRangePicker {...props} />)
      const preset = screen.getByRole('button', { name: 'Last 7 days' })
      act(() => preset.focus())
      rerender(<DateRangePicker {...props} compact />)
      expect(screen.queryByRole('grid')).toBeNull()
      expect(preset).toHaveFocus()
    })
  })

  describe('when the compact calendar opens from Custom', () => {
    it('should move the focus to the calendar instead of losing it with the presets', async () => {
      const user = userEvent.setup()
      render(
        <DateRangePickerMobile
          value={{ start: '2026-10-06', end: '2026-10-10' }}
          locale="en-US"
          presets={[{ id: 'week', label: 'Last 7 days', range: { start: '2026-10-04', end: '2026-10-10' } }]}
          onApply={vi.fn()}
          onCancel={vi.fn()}
        />
      )
      await user.click(screen.getByRole('button', { name: 'Custom' }))
      expect(document.activeElement).toHaveAccessibleName('Saturday, October 10, 2026')
    })
  })
})

describe('DateRangeDropdown', () => {
  let user: UserEvent
  const cancel = vi.fn()

  beforeEach(async () => {
    cancel.mockClear()
    user = userEvent.setup()
    render(
      <>
        <DateRangeDropdown
          triggerLabel="Last 7 days"
          value={{ start: '2026-10-04', end: '2026-10-10' }}
          locale="en-US"
          onApply={vi.fn()}
          onCancel={cancel}
        />
        <button type="button">After</button>
      </>
    )
    await user.click(screen.getByRole('button', { name: 'Last 7 days' }))
  })

  it('should open a dialog with the focus on the end of the range', () => {
    expect(screen.getByRole('dialog', { name: 'Last 7 days' })).toContainElement(document.activeElement as HTMLElement)
    expect(document.activeElement).toHaveAccessibleName('Saturday, October 10, 2026')
  })

  it('should close on Escape and give the focus back to the trigger', async () => {
    await user.keyboard('{ArrowLeft}{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Last 7 days' })).toHaveFocus()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('should close on an outside press without cancelling or returning focus to the trigger', async () => {
    await user.pointer({ keys: '[MouseLeft>]', target: document.body })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Last 7 days' })).not.toHaveFocus()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('should close when tabbing past Apply and leave focus on the next control', async () => {
    act(() => screen.getByRole('button', { name: 'Apply' }).focus())
    await user.tab()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('should stay open while the focus moves inside it', async () => {
    await user.tab()
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
  })

  it('should give the focus back to the trigger on Cancel', async () => {
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Last 7 days' })).toHaveFocus()
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('when WebKit moves focus on press before dispatching the click', () => {
  // Implicit buttons are skipped in the focus walk. A blur can unmount the target before click.
  function tap(name: string) {
    const button = screen.getByRole('button', { name })
    fireEvent.pointerDown(button, { pointerType: 'touch' })
    if (fireEvent.mouseDown(button)) {
      act(() => button.closest<HTMLElement>('[tabindex]')?.focus())
    }
    if (button.isConnected) fireEvent.click(button)
  }

  const today = '2026-10-25'
  const week = { start: '2026-10-19', end: today }
  const trigger = 'Dates'

  describe('with the Events calendar', () => {
    const select = vi.fn()

    beforeEach(() => {
      select.mockClear()
      render(
        <div tabIndex={-1}>
          <DateRangeDropdown
            selection="day"
            today={today}
            todayLabel="Today"
            min={today}
            value="2026-10-26"
            locale="en-US"
            triggerLabel={trigger}
            onSelect={select}
          />
        </div>
      )
      tap(trigger)
    })

    it('should page in both directions without closing', () => {
      tap('Next month')
      expect(screen.getByRole('grid', { name: 'November 2026' })).toBeInTheDocument()
      tap('Previous month')
      expect(screen.getByRole('grid', { name: 'October 2026' })).toBeInTheDocument()
      expect(select).not.toHaveBeenCalled()
    })

    it('should select Today', () => {
      tap('Today')
      expect(select).toHaveBeenCalledExactlyOnceWith(today)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('should close without reopening on a second trigger press', () => {
      tap(trigger)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(select).not.toHaveBeenCalled()
    })
  })

  describe.each(['default', 'shop'] as const)('with the %s range picker', (variant) => {
    const apply = vi.fn()
    const cancel = vi.fn()

    function open(compact: boolean, presets = true) {
      apply.mockClear()
      cancel.mockClear()
      render(
        <div tabIndex={-1}>
          <DateRangeDropdown
            {...(variant === 'shop' ? { monthSelect: true } : {})}
            variant={variant}
            min="2026-01-01"
            max={today}
            locale="en-US"
            triggerLabel={trigger}
            value={{ start: today, end: today }}
            compact={compact}
            presets={presets ? [{ id: 'week', label: 'Last week', range: week }] : []}
            onApply={apply}
            onCancel={cancel}
          />
        </div>
      )
      tap(trigger)
    }

    it('should commit the chosen dates on Apply', () => {
      open(true, false)
      tap('Monday, October 19, 2026')
      tap('Sunday, October 25, 2026')
      tap('Apply')
      expect(apply).toHaveBeenCalledExactlyOnceWith(week)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('should cancel without applying the draft', () => {
      open(true, false)
      tap('Monday, October 19, 2026')
      tap('Cancel')
      expect(cancel).toHaveBeenCalledOnce()
      expect(apply).not.toHaveBeenCalled()
    })

    it('should apply a compact preset immediately', () => {
      open(true)
      tap('Last week')
      expect(apply).toHaveBeenCalledExactlyOnceWith(week, 'week')
    })

    it('should show the compact calendar for Custom', () => {
      open(true)
      tap('Custom')
      expect(screen.getByRole('grid')).toBeInTheDocument()
      expect(apply).not.toHaveBeenCalled()
    })

    it('should wait for Apply after choosing a wide preset', () => {
      open(false)
      tap('Last week')
      expect(apply).not.toHaveBeenCalled()
      tap('Apply')
      expect(apply).toHaveBeenCalledExactlyOnceWith(week, 'week')
    })

    it('should close on a second trigger press', () => {
      open(true)
      tap(trigger)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(apply).not.toHaveBeenCalled()
      expect(cancel).not.toHaveBeenCalled()
    })
  })
})

describe('when the event calendar is inside a focusable page', () => {
  it('should keep month presses inside the calendar and let Tab leave it', async () => {
    const user = userEvent.setup()
    render(
      <div tabIndex={-1}>
        <DateRangeDropdown
          selection="day"
          today="2026-10-25"
          todayLabel="Today"
          min="2026-10-25"
          value="2026-10-25"
          locale="en-US"
          triggerLabel="Event dates"
          onSelect={vi.fn()}
        />
        <button type="button">After</button>
      </div>
    )
    const trigger = screen.getByRole('button', { name: 'Event dates' })
    await user.tab()
    expect(trigger).toHaveFocus()
    await user.keyboard('{Enter}{Tab}{Enter}')
    expect(screen.getByRole('grid', { name: 'November 2026' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next month' })).toHaveFocus()
    await user.tab({ shift: true })
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Previous month' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('button', { name: 'Sunday, October 25, 2026' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Next month' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Today' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('when a single-day dropdown excludes today', () => {
  it('should disable Today and commit the chosen date immediately', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <DateRangeDropdown
        selection="day"
        today="2026-10-25"
        todayLabel="Today"
        min="2026-10-26"
        value="2026-10-26"
        locale="en-US"
        triggerLabel="Event dates"
        onSelect={onSelect}
      />
    )
    const trigger = screen.getByRole('button', { name: 'Event dates' })
    await user.click(trigger)
    expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Tuesday, October 27, 2026' }))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('2026-10-27')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })
})

describe('formatDateRange', () => {
  const range = (start: string, end: string) => formatDateRange({ start, end }, 'es')

  describe.each([
    ['Node', '11\u2009–\u200913 dic 2026'],
    ['Chrome', '11–13 dic 2026'],
    ['Safari', '11 – 13 dic 2026']
  ])('when the engine is %s', (_engine, written) => {
    it('should write one plain space on each side of the separator', () => {
      const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatRange').mockReturnValue(written)
      try {
        expect(range('2026-12-11', '2026-12-13')).toBe('11 – 13 dic 2026')
      } finally {
        spy.mockRestore()
      }
    })
  })

  describe('when the range is one day', () => {
    it('should name the day once', () => {
      expect(formatDateRange({ start: '2026-12-11', end: '2026-12-11' }, 'en')).toBe('Dec 11, 2026')
    })
  })

  describe('when the range spans years', () => {
    it('should write plain spaces around the separator', () => {
      expect(formatDateRange({ start: '2026-12-30', end: '2027-01-02' }, 'en')).toBe('Dec 30, 2026 – Jan 2, 2027')
    })
  })
})

describe('DateRangePicker boundaries', () => {
  const props = {
    locale: 'en-US',
    min: '2026-10-05',
    max: '2026-12-10',
    value: { start: '2026-10-07', end: '2026-10-15' },
    onCancel: vi.fn()
  }

  it('keeps Home and End inside a week bounded on both sides', async () => {
    const user = userEvent.setup()
    render(<DateRangePicker {...props} min="2026-10-13" max="2026-10-16" value={{ start: '2026-10-13', end: '2026-10-15' }} onApply={vi.fn()} />)
    act(() => screen.getByRole('button', { name: 'Thursday, October 15, 2026' }).focus())
    await user.keyboard('{Home}')
    expect(document.activeElement).toHaveAccessibleName('Tuesday, October 13, 2026')
    await user.keyboard('{End}')
    expect(document.activeElement).toHaveAccessibleName('Friday, October 16, 2026')
  })

  it('clamps Page Down to the last day of a shorter month', async () => {
    const user = userEvent.setup()
    render(<DateRangePicker {...props} openOn="2026-10-31" onApply={vi.fn()} />)
    act(() => screen.getByRole('button', { name: 'Saturday, October 31, 2026' }).focus())
    await user.keyboard('{PageDown}')
    expect(document.activeElement).toHaveAccessibleName('Monday, November 30, 2026')
  })

  it('hides presets crossing either bound and accepts a range touching both', async () => {
    const user = userEvent.setup()
    const apply = vi.fn()
    const range = { start: props.min, end: props.max }
    const presets = [
      { id: 'before', label: 'Too early', range: { ...range, start: '2026-10-04' } },
      { id: 'within', label: 'Full range', range },
      { id: 'after', label: 'Too late', range: { ...range, end: '2026-12-11' } }
    ]
    render(<DateRangePicker {...props} presets={presets} onApply={apply} />)
    expect(screen.queryByText('Too early')).not.toBeInTheDocument()
    expect(screen.queryByText('Too late')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Full range' }))
    expect(apply).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Apply' }))
    expect(apply).toHaveBeenCalledWith(range, 'within')
  })

  it('moves the pair one month at a time and stops at each limit', async () => {
    const user = userEvent.setup()
    render(<DateRangePicker {...props} onApply={vi.fn()} />)
    const months = () =>
      screen.getAllByText(/^[A-Z][a-z]+ 2026$/).map((heading) => heading.textContent)
    const previous = screen.getByRole('button', { name: 'Previous month' })
    const next = screen.getByRole('button', { name: 'Next month' })
    expect(previous).toBeDisabled()
    await user.click(next)
    expect(months()).toEqual(['November 2026', 'December 2026'])
    expect(next).toBeDisabled()
    await user.click(previous)
    expect(months()).toEqual(['October 2026', 'November 2026'])
    expect(previous).toBeDisabled()
  })

  it('keeps the focused day from the second month as the dropdown narrows and widens', async () => {
    const user = userEvent.setup()
    const media = new EventTarget()
    let width = 768
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 767px)' && width < 768,
      addEventListener: media.addEventListener.bind(media),
      removeEventListener: media.removeEventListener.bind(media)
    }))
    try {
      const value = { ...props.value, end: '2026-11-20' }
      render(<DateRangeDropdown {...props} value={value} triggerLabel="Range" onApply={vi.fn()} />)
      await user.click(screen.getByRole('button', { name: 'Range' }))
      const day = () => screen.getByRole('button', { name: 'Friday, November 20, 2026' })
      expect(screen.getAllByRole('grid')).toHaveLength(2)
      expect(day()).toHaveFocus()
      for (width of [767, 768]) {
        act(() => {
          media.dispatchEvent(new Event('change'))
        })
        expect(screen.getAllByRole('grid')).toHaveLength(width === 767 ? 1 : 2)
        expect(screen.getByText('November 2026')).toBeVisible()
        expect(day()).toHaveFocus()
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('DateRangePicker with month and year selects', () => {
  const props = {
    monthSelect: true as const,
    locale: 'en-US',
    min: '2024-03-10',
    max: '2026-12-15',
    value: { start: '2026-11-16', end: '2026-12-15' },
    onCancel: vi.fn()
  }
  const apply = vi.fn()
  const monthSelect = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Month' })
  const yearSelect = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Year' })
  const options = (select: HTMLSelectElement) => [...select.options].map((option) => option.text)
  const shown = (select: HTMLSelectElement) => select.selectedOptions[0]?.text
  const grids = () => screen.getAllByRole('grid')
  let user: UserEvent

  beforeEach(() => {
    apply.mockClear()
    user = userEvent.setup()
  })

  describe('when two months are shown', () => {
    beforeEach(() => {
      render(<DateRangePicker {...props} onApply={apply} />)
    })

    it('should show the selects for the first month and keep each grid named by its month', () => {
      expect(shown(monthSelect())).toBe('November')
      expect(shown(yearSelect())).toBe('2026')
      expect(screen.getAllByRole('combobox')).toHaveLength(2)
      expect(screen.getByText('November 2026')).not.toBeVisible()
      expect(screen.getByText('December 2026')).toBeVisible()
      expect(grids()[0]).toHaveAccessibleName('November 2026')
      expect(grids()[1]).toHaveAccessibleName('December 2026')
    })

    it('should list the months the calendar can open on, leaving the last one to the second column', () => {
      expect(options(yearSelect())).toEqual(['2026', '2025', '2024'])
      expect(options(monthSelect())).toHaveLength(11)
      expect(options(monthSelect())).not.toContain('December')
    })

    it('should move to the picked month, keeping the focus on the select and the range as it was', async () => {
      await user.selectOptions(monthSelect(), 'February')
      expect(grids()[0]).toHaveAccessibleName('February 2026')
      expect(grids()[1]).toHaveAccessibleName('March 2026')
      expect(monthSelect()).toHaveFocus()
      expect(apply).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Apply' }))
      expect(apply).toHaveBeenCalledWith(props.value)
    })

    it('should keep the month when the year changes', async () => {
      await user.selectOptions(yearSelect(), '2025')
      expect(grids()[0]).toHaveAccessibleName('November 2025')
      expect(options(monthSelect())).toHaveLength(12)
    })

    it('should move to the nearest month when the picked year does not have the one shown', async () => {
      await user.selectOptions(monthSelect(), 'January')
      await user.selectOptions(yearSelect(), '2024')
      expect(grids()[0]).toHaveAccessibleName('March 2024')
      expect(options(monthSelect())[0]).toBe('March')
      expect(screen.getByRole('button', { name: 'Previous month' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Saturday, March 9, 2024' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Sunday, March 10, 2024' })).toBeEnabled()
    })

    it('should follow the arrows across a year', async () => {
      await user.selectOptions(monthSelect(), 'January')
      await user.click(screen.getByRole('button', { name: 'Previous month' }))
      expect(shown(monthSelect())).toBe('December')
      expect(shown(yearSelect())).toBe('2025')
    })

    it('should pick a range in the chosen month', async () => {
      await user.selectOptions(yearSelect(), '2024')
      await user.click(screen.getByRole('button', { name: 'Friday, November 1, 2024' }))
      await user.click(screen.getByRole('button', { name: 'Thursday, December 5, 2024' }))
      await user.click(screen.getByRole('button', { name: 'Apply' }))
      expect(apply).toHaveBeenCalledWith({ start: '2024-11-01', end: '2024-12-05' })
    })
  })

  describe('when one month is shown', () => {
    it('should also list the last month', () => {
      render(<DateRangePickerMobile {...props} onApply={apply} />)
      expect(shown(monthSelect())).toBe('December')
      expect(options(monthSelect())).toHaveLength(12)
    })

    it('should move the last month to the second column when it widens, with the focused day', () => {
      const { rerender } = render(<DateRangePicker {...props} compact onApply={apply} />)
      act(() => screen.getByRole('button', { name: 'Tuesday, December 15, 2026' }).focus())
      rerender(<DateRangePicker {...props} onApply={apply} />)
      expect(shown(monthSelect())).toBe('November')
      expect(grids()[1]).toHaveAccessibleName('December 2026')
      expect(screen.getByRole('button', { name: 'Tuesday, December 15, 2026' })).toHaveFocus()
    })
  })

  describe('when every selectable day is in one month', () => {
    it('should offer that month alone', () => {
      render(<DateRangePicker {...props} min="2026-12-01" onApply={apply} />)
      expect(options(monthSelect())).toEqual(['December'])
      expect(options(yearSelect())).toEqual(['2026'])
    })
  })

  describe('when the labels and the locale are given', () => {
    it('should name the selects and write their options with them', () => {
      render(
        <DateRangePicker
          {...props}
          locale="es"
          labels={{ previousMonth: 'Mes anterior', nextMonth: 'Mes siguiente', custom: 'Otro', apply: 'Aplicar', cancel: 'Cancelar', month: 'Mes', year: 'Año' }}
          onApply={apply}
        />
      )
      expect(shown(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Mes' }))).toBe('noviembre')
      expect(screen.getByRole('combobox', { name: 'Año' })).toBeVisible()
    })
  })

  it('should leave the months named by text without monthSelect', () => {
    render(<DateRangePicker {...props} monthSelect={false} onApply={apply} />)
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByText('November 2026')).toBeVisible()
  })

  it('should take the selects only with both limits, on the dark theme and for a range', () => {
    const range = { value: props.value, onApply: apply, onCancel: props.onCancel }
    const valid = <DateRangePicker {...range} monthSelect min={props.min} max={props.max} />
    // @ts-expect-error The selects list the months from `min`.
    const noMin = <DateRangePicker {...range} monthSelect max={props.max} />
    // @ts-expect-error The selects list the months up to `max`.
    const noMax = <DateRangePicker {...range} monthSelect min={props.min} />
    // @ts-expect-error WebSelect has no light look.
    const light = <DateRangePicker {...range} monthSelect min={props.min} max={props.max} theme="light" />
    const day = (
      // @ts-expect-error A single-day calendar has no selects.
      <DateRangeDropdown selection="day" monthSelect triggerLabel="Day" value="2026-12-15" today="2026-12-15" todayLabel="Today" min={props.min} max={props.max} onSelect={vi.fn()} />
    )
    expect([valid, noMin, noMax, light, day]).toHaveLength(5)
  })
})

describe('DateRangePicker resized after moving to another month', () => {
  const props = {
    locale: 'en-US',
    min: '2025-01-01',
    max: '2026-12-31',
    value: { start: '2026-11-15', end: '2026-11-15' },
    onCancel: vi.fn()
  }
  const apply = vi.fn()
  const grids = () => screen.getAllByRole('grid')
  const tabStops = () => grids().flatMap((grid) => [...grid.querySelectorAll<HTMLElement>('[tabindex="0"]')].map((day) => day.dataset.date))
  let user: UserEvent

  beforeEach(() => {
    apply.mockClear()
    user = userEvent.setup()
  })

  describe.each([
    { layout: 'with month and year selects', monthSelect: true as const },
    { layout: 'with the month named by text', monthSelect: false as const }
  ])('$layout', ({ monthSelect }) => {
    it('should keep the focused day when the last month moves to the second column', async () => {
      const { rerender } = render(<DateRangePicker {...props} monthSelect={monthSelect} compact onApply={apply} />)
      await user.click(screen.getByRole('button', { name: 'Next month' }))
      act(() => screen.getByRole('button', { name: 'Previous month' }).focus())
      while (!(document.activeElement as HTMLElement).dataset.date) await user.tab()
      expect(document.activeElement).toHaveAccessibleName('Tuesday, December 1, 2026')
      rerender(<DateRangePicker {...props} monthSelect={monthSelect} onApply={apply} />)
      expect(grids()[0]).toHaveAccessibleName('November 2026')
      expect(document.activeElement).toHaveAccessibleName('Tuesday, December 1, 2026')
      expect(tabStops()).toEqual(['2026-12-01'])
    })

    it('should keep the focused day of the second month when it narrows, though the range ends later', async () => {
      const { rerender } = render(<DateRangePicker {...props} monthSelect={monthSelect} onApply={apply} />)
      await user.click(screen.getByRole('button', { name: 'Previous month' }))
      await user.click(screen.getByRole('button', { name: 'Previous month' }))
      const day = screen.getByRole('button', { name: 'Wednesday, September 30, 2026' })
      expect(tabStops()).toEqual(['2026-09-30'])
      act(() => day.focus())
      rerender(<DateRangePicker {...props} monthSelect={monthSelect} compact onApply={apply} />)
      expect(grids()).toHaveLength(1)
      expect(grids()[0]).toHaveAccessibleName('September 2026')
      expect(document.activeElement).toHaveAccessibleName('Wednesday, September 30, 2026')
      expect(tabStops()).toEqual(['2026-09-30'])
    })

    it('should keep the month and the focus on an arrow when it narrows', async () => {
      const { rerender } = render(<DateRangePicker {...props} monthSelect={monthSelect} onApply={apply} />)
      const previous = screen.getByRole('button', { name: 'Previous month' })
      await user.click(previous)
      await user.click(previous)
      rerender(<DateRangePicker {...props} monthSelect={monthSelect} compact onApply={apply} />)
      expect(grids()[0]).toHaveAccessibleName('August 2026')
      expect(previous).toHaveFocus()
    })
  })

  describe.each([
    { name: 'Year', option: '2025', month: 'October 2025' },
    { name: 'Month', option: 'March', month: 'March 2026' }
  ])('when $option was picked in the $name select', ({ name, option, month }) => {
    it('should keep that month, the focus on the select and the draft as it narrows and widens', async () => {
      const { rerender } = render(<DateRangePicker {...props} monthSelect onApply={apply} />)
      await user.click(screen.getByRole('button', { name: 'Monday, November 9, 2026' }))
      await user.click(screen.getByRole('button', { name: 'Thursday, November 12, 2026' }))
      const select = screen.getByRole('combobox', { name })
      await user.selectOptions(select, option)
      rerender(<DateRangePicker {...props} monthSelect compact onApply={apply} />)
      expect(grids()).toHaveLength(1)
      expect(grids()[0]).toHaveAccessibleName(month)
      expect(select).toHaveFocus()
      rerender(<DateRangePicker {...props} monthSelect onApply={apply} />)
      expect(grids()[0]).toHaveAccessibleName(month)
      expect(select).toHaveFocus()
      await user.click(screen.getByRole('button', { name: 'Apply' }))
      expect(apply).toHaveBeenCalledWith({ start: '2026-11-09', end: '2026-11-12' })
    })
  })

  it('should keep the first month when it narrows with the focus on an untouched select', () => {
    const { rerender } = render(<DateRangePicker {...props} monthSelect onApply={apply} />)
    const select = screen.getByRole('combobox', { name: 'Month' })
    act(() => select.focus())
    rerender(<DateRangePicker {...props} monthSelect compact onApply={apply} />)
    expect(grids()[0]).toHaveAccessibleName('October 2026')
    expect(select).toHaveFocus()
  })
})

describe("DateRangePicker in the Shop's look", () => {
  const props = { value: { start: '2026-10-20', end: '2026-10-26' }, locale: 'en-US', onApply: vi.fn(), onCancel: vi.fn() }
  const marks = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[data-theme]')].map(({ dataset }) => [dataset.variant, dataset.theme])

  it.each([
    { variant: 'shop' as const, theme: undefined, expected: ['shop', 'dark'] },
    { variant: 'shop' as const, theme: 'light' as const, expected: ['shop', 'dark'] },
    { variant: undefined, theme: 'light' as const, expected: [undefined, 'light'] },
    { variant: undefined, theme: undefined, expected: [undefined, 'dark'] }
  ])('should mark the dropdown and its panel as $expected for variant $variant and theme $theme', async ({ variant, theme, expected }) => {
    const user = userEvent.setup()
    const { container } = render(<DateRangeDropdown {...props} variant={variant} theme={theme} triggerLabel="Period" />)
    await user.click(screen.getByRole('button', { name: 'Period' }))
    expect(marks(container)).toEqual([expected, expected])
  })

  it('should not be offered for a single day', () => {
    const day = (
      // @ts-expect-error A single-day calendar has no Shop look.
      <DateRangeDropdown selection="day" variant="shop" triggerLabel="Day" value="2026-12-15" today="2026-12-15" todayLabel="Today" onSelect={vi.fn()} />
    )
    expect(day).toBeDefined()
  })
})

describe('DateRangePicker with two presets that cover the same days', () => {
  // As on 7 January: the year so far is also the last seven days.
  const week = { start: '2026-01-01', end: '2026-01-07' }
  const props = {
    locale: 'en-US',
    max: '2026-01-07',
    value: week,
    presets: [
      { id: '7d', label: 'Last 7 days', range: week },
      { id: 'year', label: 'This year', range: { ...week } },
      { id: 'two', label: 'Last 2 days', range: { start: '2026-01-06', end: '2026-01-07' } }
    ],
    onCancel: vi.fn()
  }
  const apply = vi.fn()
  const preset = (name: string) => screen.getByRole('button', { name })
  const marked = () => props.presets.map(({ label }) => label).filter((label) => preset(label).getAttribute('aria-pressed') === 'true')
  const day = (name: string) => screen.getByRole('button', { name })
  let user: UserEvent

  beforeEach(() => {
    apply.mockClear()
    user = userEvent.setup()
  })

  it.each([
    ['Last 7 days', '7d'],
    ['This year', 'year']
  ])('should mark %s alone once chosen, and apply it by its id', async (label, id) => {
    render(<DateRangePicker {...props} presetId="two" value={props.presets[2]!.range} onApply={apply} />)
    expect(marked()).toEqual(['Last 2 days'])
    await user.click(preset(label))
    expect(marked()).toEqual([label])
    await user.click(preset('Apply'))
    expect(apply).toHaveBeenCalledExactlyOnceWith(week, id)
  })

  it.each([
    ['7d', 'Last 7 days'],
    ['year', 'This year']
  ])('should open with the preset named by %s marked, and go back to it on Cancel', async (presetId, label) => {
    render(<DateRangePicker {...props} presetId={presetId} onApply={apply} />)
    expect(marked()).toEqual([label])
    await user.click(preset('Last 2 days'))
    expect(marked()).toEqual(['Last 2 days'])
    await user.click(preset('Cancel'))
    expect(marked()).toEqual([label])
  })

  it('should apply the preset pressed at once when compact', async () => {
    render(<DateRangePickerMobile {...props} presetId="7d" onApply={apply} />)
    expect(marked()).toEqual(['Last 7 days'])
    await user.click(preset('This year'))
    expect(apply).toHaveBeenCalledExactlyOnceWith(week, 'year')
  })

  it('should mark none and name none when the days are picked by hand or no preset is given', async () => {
    const { unmount } = render(<DateRangePicker {...props} onApply={apply} />)
    expect(marked()).toEqual([])
    unmount()
    render(<DateRangePicker {...props} presetId="year" onApply={apply} />)
    await user.click(day('Thursday, January 1, 2026'))
    await user.click(day('Wednesday, January 7, 2026'))
    expect(marked()).toEqual([])
    await user.click(preset('Apply'))
    expect(apply.mock.calls).toEqual([[week]])
  })

  it('should keep days picked by hand apart from the preset that covers them when the caller names its preset', async () => {
    const { unmount } = render(<DateRangePicker {...props} presetId="year" onApply={apply} />)
    await user.click(day('Tuesday, January 6, 2026'))
    await user.click(day('Wednesday, January 7, 2026'))
    expect(marked()).toEqual([])
    await user.click(preset('Apply'))
    expect(apply.mock.calls).toEqual([[props.presets[2]!.range]])
    unmount()
    render(<DateRangePicker {...props} presetId="custom" value={props.presets[2]!.range} onApply={apply} />)
    expect(marked()).toEqual([])
  })

  it('should mark and name a preset that alone covers the days when the caller names none', async () => {
    render(<DateRangePicker {...props} onApply={apply} />)
    await user.click(day('Tuesday, January 6, 2026'))
    await user.click(day('Wednesday, January 7, 2026'))
    expect(marked()).toEqual(['Last 2 days'])
    await user.click(preset('Apply'))
    expect(apply).toHaveBeenCalledExactlyOnceWith(props.presets[2]!.range, 'two')
  })
})
