import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PopupHost, ToastHost, closeTopPopup, resetPopups } from '../../design'
import { openPassport } from '../../features/profile/Passport'
import { SessionProvider } from '../../features/session/SessionContext'
import { receiveProfile, setProfileRequester } from '../../features/session/profileStore'
import { resetTrustedLinks } from '../../features/chat/chatLinkPrompts'
import type { EngineSession } from '../../features/session/useEngineSession'
import { fakeSession, renderSettled } from '../harness'

const host = vi.hoisted(() => ({ native: false }))
vi.mock('@hud-host', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isNativeHud: () => host.native
}))

// The prompt itself is tested in chatLinkPrompts.test.tsx; this drives it from the links of a passport.
const PROMPT = { name: 'Are you sure you want to follow this link?' }
const ALWAYS = { name: 'Always allow links from this domain' }

let open: ReturnType<typeof vi.spyOn>
let session: EngineSession

beforeEach(async () => {
  host.native = false
  open = vi.spyOn(window, 'open').mockReturnValue(null)
  setProfileRequester(vi.fn())
  // The equipped items' sale lookup: nothing is on sale, and no request leaves the test.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [] })))
  receiveProfile('0xabc', {
    address: '0xabc',
    name: 'Alice',
    hasClaimedName: true,
    isGuest: false,
    links: [
      { title: 'Blog', url: 'https://alice.example/blog' },
      { title: 'Shop', url: 'https://alice.example/shop' },
      { title: 'Official', url: 'https://decentraland.org/' }
    ]
  })
  session = fakeSession()
  await renderSettled(
    <SessionProvider value={session}>
      <PopupHost />
      <ToastHost />
    </SessionProvider>
  )
  act(() => {
    openPassport('0xabc')
  })
})
afterEach(() => {
  act(() => resetPopups())
  resetTrustedLinks()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const link = (name: string): HTMLElement => screen.getByRole('link', { name })
const press = (name: string): Promise<void> => userEvent.click(screen.getByRole('button', { name }))

describe('a link on a passport', () => {
  it('should ask first, with its address, and open once the player continues', async () => {
    expect(fireEvent.click(link('Blog'))).toBe(false) // the browser's own navigation is prevented
    const dialog = await screen.findByRole('dialog', PROMPT)
    expect(dialog.textContent).toContain('https://alice.example/blog')
    expect(open).not.toHaveBeenCalled()
    await press('Continue')
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    expect(open).toHaveBeenCalledWith('https://alice.example/blog', '_blank', 'noopener,noreferrer')
    expect(screen.queryByRole('dialog', PROMPT)).toBeNull()
    expect(screen.getByText('Alice')).toBeTruthy() // the passport stays
  })

  it('should open nothing when the player cancels or dismisses the prompt, and ask again the next time', async () => {
    await userEvent.click(link('Blog'))
    await screen.findByRole('dialog', PROMPT)
    await press('Cancel')
    await waitFor(() => expect(screen.queryByRole('dialog', PROMPT)).toBeNull())
    await userEvent.click(link('Blog'))
    await screen.findByRole('dialog', PROMPT)
    act(() => closeTopPopup())
    await waitFor(() => expect(screen.queryByRole('dialog', PROMPT)).toBeNull())
    expect(open).not.toHaveBeenCalled()
    expect(screen.getByText('Alice')).toBeTruthy()
  })

  it('should ask for a middle click too, and give the browser no other way to open it', async () => {
    expect(fireEvent.contextMenu(link('Blog'))).toBe(false)
    expect(fireEvent.dragStart(link('Blog'))).toBe(false)
    expect(fireEvent(link('Blog'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 }))).toBe(false)
    expect(screen.queryByRole('dialog', PROMPT)).toBeNull()
    expect(fireEvent(link('Blog'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))).toBe(false)
    expect(await screen.findByRole('dialog', PROMPT)).toBeTruthy()
    expect(open).not.toHaveBeenCalled()
  })

  it('should open without asking only on a host the player chose to always allow; no host is trusted beforehand', async () => {
    await userEvent.click(link('Blog'))
    await userEvent.click(await screen.findByRole('checkbox', ALWAYS))
    await press('Continue')
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    await userEvent.click(link('Shop'))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    expect(open).toHaveBeenLastCalledWith('https://alice.example/shop', '_blank', 'noopener,noreferrer')
    expect(screen.queryByRole('dialog', PROMPT)).toBeNull()
    await userEvent.click(link('Official'))
    expect(await screen.findByRole('dialog', PROMPT)).toBeTruthy()
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('should open through the engine on the native client, once the player continues', async () => {
    host.native = true
    await userEvent.click(link('Blog'))
    await screen.findByRole('dialog', PROMPT)
    expect(session.openExternalUrl).not.toHaveBeenCalled()
    await press('Continue')
    await waitFor(() => expect(session.openExternalUrl).toHaveBeenCalledWith('https://alice.example/blog'))
    expect(open).not.toHaveBeenCalled()
  })
})
