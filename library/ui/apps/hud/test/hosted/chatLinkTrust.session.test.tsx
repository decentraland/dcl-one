import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PopupHost, closeTopPopup, resetPopups } from '../../design'
import { confirmOpenLink, resetTrustedLinks } from '../../features/chat/chatLinkPrompts'
import { renderSession, enterAsGuest } from '../harness'

// The prompt itself is tested in chatLinkPrompts.test.tsx; this drives the session's sign-out.
afterEach(() => {
  act(() => resetPopups())
  resetTrustedLinks()
  vi.restoreAllMocks()
})

function start(run: () => Promise<void>): Promise<void> {
  let done!: Promise<void>
  act(() => {
    done = run()
  })
  return done
}

describe('links trusted this session', () => {
  it('signing out forgets them: the next account is asked again', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    let done = start(() => confirmOpenLink('https://decentraland.org/play', vi.fn(async () => true)))
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Always allow links from this domain' }))
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await done
    await start(() => confirmOpenLink('https://decentraland.org/blog', vi.fn(async () => true)))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(open).toHaveBeenCalledTimes(2)

    await act(async () => h.session().logout())
    done = start(() => confirmOpenLink('https://decentraland.org/blog', vi.fn(async () => true)))
    expect(await screen.findByRole('dialog', { name: 'Are you sure you want to follow this link?' })).toBeTruthy()
    act(() => closeTopPopup())
    await done
    expect(open).toHaveBeenCalledTimes(2)
  })
})
