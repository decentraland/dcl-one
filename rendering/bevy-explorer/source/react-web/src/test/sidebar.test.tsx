// react-web's own Sidebar behaviour: its Shop is the web Shop, and native opens the help page through the
// engine. The shared Sidebar tests are library/ui/apps/hud/test/hosted/sidebar.test.tsx.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Sidebar } from '@hud/features/sidebar/Sidebar'
import { renderSettled, fakeSession } from '@hud/test/harness'
import { openHelpPage } from '@hud/features/bugReport/helpPage'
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

// The help page goes through this host's own `isNativeHud` (`@hud-host`), not a mocked host.
it.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false]
])('opens the help page through the host that can open a browser (native=%s, signed in=%s)', (native, signedIn) => {
  vi.spyOn(boot, 'isNativeHud').mockReturnValue(native)
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const session = fakeSession()
  session.login.authenticated = signedIn
  openHelpPage(session)
  if (native) {
    expect(session.nav).toHaveBeenCalledWith('support', signedIn ? undefined : { preAuth: true })
    expect(open).not.toHaveBeenCalled()
  } else {
    expect(open).toHaveBeenCalledWith('https://decentraland.org/help/', '_blank', 'noopener')
    expect(session.nav).not.toHaveBeenCalled()
  }
})
