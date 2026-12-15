// /play's own Sidebar behaviour: its Shop is the in-world Shop. The shared Sidebar tests are
// library/ui/apps/hud/test/hosted/sidebar.test.tsx.
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Sidebar } from '@hud/features/sidebar/Sidebar'
import { fakeSession } from '@hud/test/harness'

// Unity parity for the nav rail (unity-explorer DCL/UI/Sidebar/SidebarView.cs).
describe('Sidebar on /play', () => {
  it('Shop sits between Discover and System and opens the in-world Shop itself, with no panel', async () => {
    const session = fakeSession()
    render(<Sidebar session={session} />)
    const labels = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))
    expect(labels.slice(labels.indexOf('Discover'), labels.indexOf('System') + 1)).toEqual(['Discover', 'Shop', 'System'])
    await userEvent.click(screen.getByRole('button', { name: 'Shop' }))
    expect(session.shop.toggle).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Shop' })).toBeNull()
  })

  it('closes a panel open beside the bar when it opens the Shop', async () => {
    const session = fakeSession()
    render(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Discover' }))
    expect(screen.getByRole('button', { name: 'Discover' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Shop' }))
    expect(screen.getByRole('button', { name: 'Discover' })).toHaveAttribute('aria-pressed', 'false')
    expect(session.shop.toggle).toHaveBeenCalledTimes(1)
  })

  it('shows Shop pressed while the Shop is open', () => {
    const session = fakeSession()
    render(<Sidebar session={{ ...session, shop: { ...session.shop, open: true } }} />)
    expect(screen.getByRole('button', { name: 'Shop' })).toHaveAttribute('aria-pressed', 'true')
  })

})
