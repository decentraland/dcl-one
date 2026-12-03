import { afterEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BackpackModal } from '../features/backpack/BackpackModal'
import { SessionProvider } from '../features/session/SessionContext'
import { fakeSession } from './harness'

afterEach(cleanup)

const session = fakeSession()

/** The lobby behind (its Shop pill, Notifications) and, open or not, the Shop's modal: a roving tab list whose
 *  unselected tab is out of the Tab sequence, the selected one, a control, and the modal's own Close. */
function view(open: boolean, popup = false): React.JSX.Element {
  return (
    <SessionProvider value={session}>
      <button type="button">Shop pill</button>
      <button type="button">Notifications</button>
      {open && (
        <BackpackModal label="Shop" onClose={() => undefined}>
          <div role="tablist">
            <button type="button" role="tab" tabIndex={-1} aria-selected="false">
              All
            </button>
            <button type="button" role="tab" tabIndex={0} aria-selected="true">
              Wearables
            </button>
          </div>
          <button type="button">Cart</button>
        </BackpackModal>
      )}
      {popup && <button type="button">Confirm purchase</button>}
    </SessionProvider>
  )
}

const focused = (): string | null => (document.activeElement as HTMLElement | null)?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? null

// A menu page over the lobby (the Backpack, the Shop) takes the keyboard while it is open.
describe('the lobby modal', () => {
  it('is the Shop’s wider frame when asked for, and the Backpack’s otherwise', () => {
    const frame = (size?: 'wide') => (
      <SessionProvider value={session}>
        <BackpackModal label={size ? 'Shop' : 'Backpack'} size={size} onClose={() => undefined}>
          <span />
        </BackpackModal>
      </SessionProvider>
    )
    render(frame('wide'))
    expect(screen.getByRole('dialog', { name: 'Shop' }).className).toMatch(/wide/)
    cleanup()
    render(frame())
    expect(screen.getByRole('dialog', { name: 'Backpack' }).className).not.toMatch(/wide/)
  })

  it('moves focus into itself and gives it back to the opener on close', () => {
    const { rerender } = render(view(false))
    const opener = screen.getByRole('button', { name: 'Shop pill' })
    opener.focus()
    rerender(view(true))
    expect(screen.getByRole('dialog', { name: 'Shop' })).toHaveFocus()
    rerender(view(false))
    expect(opener).toHaveFocus()
  })

  it('cycles Tab and Shift+Tab over the tab stops only, from where it starts too, never reaching the lobby', async () => {
    render(view(true))
    // Shift+Tab from the dialog itself: the last stop, its Close
    await userEvent.tab({ shift: true })
    expect(focused()).toBe('Close')
    // Tab from Close: the first stop, the selected tab, never the unselected one
    await userEvent.tab()
    expect(focused()).toBe('Wearables')
    // Shift+Tab from the first stop: back to Close
    await userEvent.tab({ shift: true })
    expect(focused()).toBe('Close')
  })

  it('leaves the keyboard to an upper dialog that holds the focus', () => {
    render(view(true, true))
    const confirm = screen.getByRole('button', { name: 'Confirm purchase' })
    confirm.focus()
    // the modal's trap neither takes the key nor moves the focus: the upper dialog's own trap handles it
    expect(fireEvent.keyDown(confirm, { key: 'Tab', shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(confirm, { key: 'Tab' })).toBe(true)
    expect(confirm).toHaveFocus()
  })
})
