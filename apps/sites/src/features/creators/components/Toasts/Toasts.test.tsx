// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TranslationProvider } from '@/data/lib/creators/intl'
import { useNotifications } from '@/data/lib/creators/notifications'
import { Modal } from '../Modal'
import { Toasts } from './Toasts'

beforeEach(() => {
  useNotifications.setState({ toasts: [] })
})

function renderToasts() {
  return render(
    <TranslationProvider>
      <Toasts />
    </TranslationProvider>
  )
}

describe('Toasts', () => {
  it('renders each toast with the icon of its type and none for a plain toast', () => {
    const { showToast } = useNotifications.getState()
    showToast('Saved')
    showToast('Failed', { type: 'error' })
    showToast('Heads up', { type: 'warn' })
    showToast('FYI', { type: 'info' })
    showToast('Plain', { type: null })
    renderToasts()

    const cards = screen.getAllByTestId('toast')
    expect(cards.map(card => card.getAttribute('data-type'))).toEqual(['success', 'error', 'warn', 'info', null])
    expect(cards.map(card => [...card.querySelectorAll('svg')].some(icon => !icon.closest('button')))).toEqual([
      true,
      true,
      true,
      true,
      false
    ])
    expect(screen.getByRole('alert')).toHaveTextContent('Failed')
  })

  it.each([false, true])('moves into a dialog and out again, keeping its time (pointed at: %s)', pointed => {
    vi.useFakeTimers()
    try {
      useNotifications.getState().showToast('Saved', { durationMs: 5000 })
      const page = (dialog: boolean) => (
        <TranslationProvider>
          <Toasts />
          {dialog && (
            <Modal title="Sell" onClose={() => {}} testId="sell">
              <p>Price</p>
            </Modal>
          )}
        </TranslationProvider>
      )
      const { rerender } = render(page(false))
      const toast = screen.getByTestId('toast')
      act(() => void vi.advanceTimersByTime(3000))
      rerender(page(true))
      expect(screen.getByRole('dialog')).toContainElement(toast)
      if (pointed) fireEvent.pointerEnter(screen.getByText('Saved'))
      rerender(page(false))
      expect(screen.getByTestId('toast')).toBe(toast)
      act(() => void vi.advanceTimersByTime(2100))
      expect(screen.queryByTestId('toast')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses a toast from its close button', async () => {
    useNotifications.getState().showToast('Saved')
    renderToasts()
    await userEvent.click(screen.getByRole('button'))
    expect(screen.queryByTestId('toast')).not.toBeInTheDocument()
  })
})
