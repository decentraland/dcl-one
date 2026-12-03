// react-web's own Sidebar behaviour: its Shop is the web Shop, and the Session section's report
// action opens the bug report form on either host. The shared Sidebar tests are
// library/ui/apps/hud/test/hosted/sidebar.test.tsx.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Sidebar } from '@hud/features/sidebar/Sidebar'
import { renderSettled, fakeSession } from '@hud/test/harness'
import { DebugPanelHost } from '@hud/features/debug/DebugPanel'
import { requestDebugPanel } from '@hud/features/debug/useDebugPanel'
import { hasOpenPopup, resetPopups } from '@hud/design/popups'
import * as boot from '../lib/bootMode'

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

it.each([true, false])('opens the bug report form from the Session section on either host (native=%s)', async (native) => {
  vi.spyOn(boot, 'isNativeHud').mockReturnValue(native)
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const session = fakeSession()
  session.runDebugCommand = vi.fn(async (line) => line === '/debug_panel' ? '[]' : 'false')
  await renderSettled(<><Sidebar session={session} /><DebugPanelHost session={session} /></>)
  act(() => requestDebugPanel('Session', vi.fn()))
  const panel = within(await screen.findByRole('dialog', { name: 'Debug panel' }))
  await userEvent.click(await panel.findByRole('button', { name: 'Report a bug' }))
  expect(hasOpenPopup()).toBe(true)
  expect(open).not.toHaveBeenCalled()
  expect(session.nav).not.toHaveBeenCalled()
  resetPopups()
})
