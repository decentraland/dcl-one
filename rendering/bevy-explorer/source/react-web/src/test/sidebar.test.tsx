// react-web's own Sidebar behaviour: its Shop is the web Shop. The shared Sidebar tests are
// library/ui/apps/hud/test/hosted/sidebar.test.tsx.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Sidebar } from '@hud/features/sidebar/Sidebar'
import { renderSettled, fakeSession } from '@hud/test/harness'

// Unity parity for the nav rail (unity-explorer DCL/UI/Sidebar/SidebarView.cs).
afterEach(() => vi.restoreAllMocks())

describe('Sidebar on react-web', () => {
  it('Shop opens the shop with the web client utm source, between Discover and System, and opens no panel', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await renderSettled(<Sidebar session={fakeSession()} />)
    const labels = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))
    expect(labels.slice(labels.indexOf('Discover'), labels.indexOf('System') + 1)).toEqual(['Discover', 'Shop', 'System'])
    await userEvent.click(screen.getByRole('button', { name: 'Shop' }))
    expect(open).toHaveBeenCalledWith('https://decentraland.org/shop?utm_source=bevy-web-client', '_blank', 'noopener')
    expect(screen.queryByRole('dialog', { name: 'Shop' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Shop' })).toHaveAttribute('aria-pressed', 'false')
  })

})
