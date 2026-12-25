// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TranslationProvider } from '@/data/lib/creators/intl'
import { MultiSelect } from './MultiSelect'

const options = [
  { value: 'to_review', label: 'To review' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' }
]

function renderSelect(values: string[], variant?: 'compact') {
  const onChange = vi.fn()
  render(
    <TranslationProvider>
      <MultiSelect
        values={values}
        options={options}
        onChange={onChange}
        placeholder="All statuses"
        ariaLabel="Status"
        variant={variant}
        testId="status"
      />
    </TranslationProvider>
  )
  return onChange
}

describe('MultiSelect', () => {
  it('lists every pick on the trigger, or the placeholder with none', () => {
    renderSelect(['to_review', 'approved'])
    expect(screen.getByTestId('status')).toHaveTextContent('To review, Approved')
  })

  it('counts the picks beyond the first on the compact trigger', () => {
    renderSelect(['to_review', 'approved', 'rejected'], 'compact')
    expect(screen.getByTestId('status')).toHaveTextContent('To review +2')
    expect(screen.getByRole('combobox', { name: 'Status' })).toBe(screen.getByTestId('status'))
  })

  it('shows the placeholder with nothing picked', () => {
    renderSelect([], 'compact')
    expect(screen.getByTestId('status')).toHaveTextContent('All statuses')
  })

  it('keeps the order things were picked in', () => {
    const onChange = renderSelect(['rejected', 'to_review'])
    fireEvent.click(screen.getByTestId('status'))
    fireEvent.click(screen.getByTestId('status-option-approved'))
    expect(onChange).toHaveBeenLastCalledWith(['rejected', 'to_review', 'approved'])
    fireEvent.click(screen.getByTestId('status-option-to_review'))
    expect(onChange).toHaveBeenLastCalledWith(['rejected'])
  })

  it('toggles a pick without closing the list', () => {
    const onChange = renderSelect(['to_review'])
    fireEvent.click(screen.getByTestId('status'))
    fireEvent.click(screen.getByTestId('status-option-approved'))
    expect(onChange).toHaveBeenCalledWith(['to_review', 'approved'])
    expect(screen.getByTestId('status-listbox')).toBeInTheDocument()
  })
})
