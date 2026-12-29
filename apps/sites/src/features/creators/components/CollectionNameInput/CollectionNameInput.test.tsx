// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TranslationProvider } from '@/data/lib/creators/intl'
import { CollectionNameInput } from './CollectionNameInput'

const wrapper = ({ children }: { children: ReactNode }) => <TranslationProvider>{children}</TranslationProvider>

describe('CollectionNameInput', () => {
  it('reports typed values and counts characters against the limit', async () => {
    const onChange = vi.fn()
    render(<CollectionNameInput value="Hallo" onChange={onChange} testId="name" />, { wrapper })
    expect(screen.getByText('5/32')).toBeInTheDocument()
    await userEvent.type(screen.getByTestId('name-input'), 'w')
    expect(onChange).toHaveBeenCalledWith('Hallow')
  })

  it('shows the uniqueness hint until an error replaces it', () => {
    const { rerender } = render(<CollectionNameInput value="" onChange={() => {}} testId="name" />, { wrapper })
    const input = screen.getByTestId('name-input')
    expect(input).toHaveAccessibleDescription(/unique/i)
    expect(input).not.toBeInvalid()
    rerender(<CollectionNameInput value="" onChange={() => {}} error="Taken" testId="name" />)
    expect(input).toHaveAccessibleDescription(/Taken/)
    expect(input).not.toHaveAccessibleDescription(/unique/i)
    expect(input).toBeInvalid()
  })
})
