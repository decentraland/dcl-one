import { afterEach, describe, expect, it } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BackpackModal } from '../features/backpack/BackpackModal'
import { SessionProvider } from '../features/session/SessionContext'
import { fakeSession } from './harness'

afterEach(cleanup)

// A menu page over the lobby (the Backpack, the Shop) takes the keyboard while it is open.
describe('the lobby modal', () => {
  it('moves focus into itself, keeps Tab and Shift+Tab inside, and gives it back to the opener on close', async () => {
    const session = fakeSession()
    const view = (open: boolean): React.JSX.Element => (
      <SessionProvider value={session}>
        <button type="button">Shop pill</button>
        <button type="button">Notifications</button>
        {open && (
          <BackpackModal label="Shop" onClose={() => undefined}>
            <button type="button">Wearables</button>
            <button type="button">Cart</button>
          </BackpackModal>
        )}
      </SessionProvider>
    )
    const { rerender } = render(view(false))
    const opener = screen.getByRole('button', { name: 'Shop pill' })
    opener.focus()
    rerender(view(true))
    const dialog = screen.getByRole('dialog', { name: 'Shop' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    await userEvent.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Wearables' }))
    await userEvent.tab()
    await userEvent.tab()
    // past the last control (Close) it comes back to the first, never the lobby behind
    expect(dialog.parentElement!.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Notifications' }))
    await userEvent.tab({ shift: true })
    expect(dialog.parentElement!.contains(document.activeElement)).toBe(true)
    rerender(view(false))
    expect(document.activeElement).toBe(opener)
  })
})
