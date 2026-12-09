import { afterEach, describe, expect, it, vi } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { siteUrl } from '@hud-host'
import { Sidebar } from '../features/sidebar/Sidebar'
import { fakeSession, renderSettled } from './harness'

// The cases below are for a host with no in-world Shop. The Play host has one, and this file runs in its project too,
// so the switch is set here and not read from the host.
vi.mock('@hud-host', async (original) => ({ ...(await original<object>()), IN_WORLD_SHOP: false }))

afterEach(() => {
  vi.restoreAllMocks()
  history.replaceState(null, '', location.pathname)
})

// A host with no in-world Shop: its bar opens the web Shop. The mock HUD has no engine, and opens its Shop all the
// same so it can be seen beside the bar.
describe('the bar’s Shop button', () => {
  it('?mock=1 opens the in-world Shop in place of the web Shop, with no panel', async () => {
    history.replaceState(null, '', '?mock=1')
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const session = fakeSession()
    await renderSettled(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Shop' }))
    expect(session.shop.toggle).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Shop' })).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it.each(['', '?mock=0', '?mockhold=welcome'])('without the mock switch (%s) opens the web Shop', async (search) => {
    history.replaceState(null, '', search === '' ? location.pathname : search)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const session = fakeSession()
    await renderSettled(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Shop' }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(String(open.mock.calls[0]![0]).startsWith(`${siteUrl('/shop')}?utm_source=`)).toBe(true)
    expect(session.shop.toggle).not.toHaveBeenCalled()
  })
})
