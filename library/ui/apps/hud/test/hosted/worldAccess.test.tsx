import { describe, it, expect, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FakeDriver, renderSession, enterAsGuest } from '../harness'
import { WorldPasswordDialog, openWorldPasswordDialog } from '../../features/worldAccess/WorldPasswordDialog'
import { PopupHost, closeTopPopup, resetPopups } from '../../design'
import { openTravelError } from '../../features/session/TravelError'
import { DEFAULT_REALM } from '@hud-host'
import type { WorldAccessDeniedMessage, WorldPasswordRequestMessage } from '@explorer-core/engine/protocol'

const REQ: WorldPasswordRequestMessage = { kind: 'worldPasswordRequest', world: 'secret-garden.dcl.eth' }

const DENIED: WorldAccessDeniedMessage = {
  kind: 'worldAccessDenied',
  world: REQ.world,
  reason: "you are not on this world's access list",
  inviteOnly: true,
  link: true
}

describe('World link recovery', () => {
  it('sends an invitation-only link to Genesis and reports the same reason as /goto once', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(DENIED)
    h.driver.emit(DENIED)
    expect(h.driver.sentOf('teleport')).toEqual([expect.objectContaining({ realm: DEFAULT_REALM, x: 0, y: 0 })])
    expect(h.session().chat.messages.filter(({ message }) => message === `🔴 Error: ${DENIED.reason}`)).toHaveLength(1)
    expect(h.session().worldLinkRecovery.error).toBeNull()
  })

  it('keeps an exit available after cancelling the link password and after a failed jump', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit({ ...REQ, link: true })
    act(() => h.session().worldPassword.resolve(null))
    const reason = 'this world needs a password to enter'
    h.driver.emit({ ...DENIED, inviteOnly: false, reason })
    expect(h.session().worldPassword.pending).toBeNull()
    expect(h.session().worldLinkRecovery.error).toBe(reason)
    expect(h.driver.sentOf('teleport')).toHaveLength(0)

    act(() => h.session().worldLinkRecovery.jumpToGenesis())
    const firstJump = h.driver.last('teleport')!
    expect(firstJump.realm).toBe(DEFAULT_REALM)
    h.driver.emit({ kind: 'travelResult', travelId: firstJump.travelId!, realm: DEFAULT_REALM, ok: false, message: 'Genesis unavailable' })
    expect(h.session().worldLinkRecovery.error).toBe('Genesis unavailable')
    act(() => h.session().worldLinkRecovery.jumpToGenesis())
    const secondJump = h.driver.last('teleport')!
    expect(secondJump.travelId).not.toBe(firstJump.travelId)
    h.driver.emit({ kind: 'travelResult', travelId: secondJump.travelId!, realm: DEFAULT_REALM, ok: true })
    expect(h.session().worldLinkRecovery.error).toBeNull()
  })

  it('offers a non-dismissible recovery action for a held link', async () => {
    resetPopups()
    render(<PopupHost />)
    const jump = vi.fn()
    let close!: () => void
    act(() => { close = openTravelError('World entry refused', jump, { recoverWorldLink: true }) })
    try {
      act(() => closeTopPopup())
      expect(screen.getByText('World entry refused')).toBeVisible()
      await userEvent.click(screen.getByRole('button', { name: 'Jump to Genesis Plaza' }))
      expect(jump).toHaveBeenCalledOnce()
    } finally {
      act(() => close())
    }
  })

  it.each([false, true])('recovers the link released after terms when travel answers first = %s', async (resultFirst) => {
    const url = location.href
    history.replaceState(null, '', `/?realm=${REQ.world}`)
    try {
      const driver = new FakeDriver()
      driver.welcome = null
      const h = renderSession({ userId: null }, driver)
      await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
      act(() => h.session().login.exploreAsGuest())
      await waitFor(() => expect(driver.sentOf('getWelcome')).toHaveLength(1))
      driver.emit({ kind: 'welcome', terms: true, newProfile: false })
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(driver.last('changeRealm')?.realm).toBe(REQ.world))
      const travelId = driver.last('changeRealm')!.travelId!
      const result = { kind: 'travelResult', travelId, realm: REQ.world, ok: false, message: DENIED.reason } as const
      const denial = { ...DENIED, link: false }
      driver.emit(resultFirst ? result : denial)
      driver.emit(resultFirst ? denial : result)
      expect(driver.sentOf('teleport')).toEqual([expect.objectContaining({ realm: DEFAULT_REALM })])
      expect(h.session().worldLinkRecovery.error).toBeNull()
      expect(h.session().travelError).toBeNull()
    } finally {
      history.replaceState(null, '', url)
    }
  })

  it('leaves an in-world refusal to the ordinary travel feedback', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit({ ...DENIED, link: false })
    expect(h.driver.sentOf('teleport')).toHaveLength(0)
    expect(h.session().worldLinkRecovery.error).toBeNull()
  })
})

// DOMAIN: world access — the engine's password prompt for a protected world is held, and the
// player's answer is posted back.
describe('world access domain', () => {
  it('holds an incoming password prompt', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    expect(h.session().worldPassword.pending).toMatchObject({ world: 'secret-garden.dcl.eth' })
  })

  it('answering posts the password and clears the prompt', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('hunter2'))
    expect(h.driver.last('worldPasswordResolve')).toEqual({ kind: 'worldPasswordResolve', password: 'hunter2' })
    expect(h.session().worldPassword.pending).toBeNull()
  })

  it('giving up posts a null password', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve(null))
    expect(h.driver.last('worldPasswordResolve')).toEqual({ kind: 'worldPasswordResolve', password: null })
  })

  it('an answer with no prompt open is dropped', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().worldPassword.resolve('x'))
    expect(h.driver.last('worldPasswordResolve')).toBeUndefined()
  })

  it('a re-ask with the reason replaces the prompt', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    h.driver.emit({ ...REQ, error: 'Incorrect password' })
    expect(h.session().worldPassword.pending).toMatchObject({ error: 'Incorrect password' })
  })

  it('a prompt for a newer travel replaces the unanswered one', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    h.driver.emit({ ...REQ, world: 'other.dcl.eth' })
    expect(h.session().worldPassword.pending).toMatchObject({ world: 'other.dcl.eth' })
    expect(h.driver.last('worldPasswordResolve')).toBeUndefined()
  })

  it('a withdrawn prompt is dropped without an answer', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    h.driver.emit({ kind: 'worldPasswordWithdrawn' })
    expect(h.session().worldPassword.pending).toBeNull()
    expect(h.driver.last('worldPasswordResolve')).toBeUndefined()
  })
})

describe('openWorldPasswordDialog', () => {
  it('closing through the handle is not an answer', () => {
    resetPopups()
    const resolve = vi.fn()
    const close = openWorldPasswordDialog(REQ, resolve)
    close()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('Escape gives up', () => {
    resetPopups()
    const resolve = vi.fn()
    openWorldPasswordDialog(REQ, resolve)
    closeTopPopup()
    expect(resolve).toHaveBeenCalledWith(null)
  })
})

describe('WorldPasswordDialog', () => {
  it('names the world and shows the refusal reason', () => {
    render(<WorldPasswordDialog request={{ ...REQ, error: 'Incorrect password' }} onResolve={vi.fn()} />)
    expect(screen.getByText('secret-garden.dcl.eth')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Incorrect password')
  })

  it('Enter submits the typed password', async () => {
    const onResolve = vi.fn()
    render(<WorldPasswordDialog request={REQ} onResolve={onResolve} />)
    expect(screen.getByRole('button', { name: 'Enter' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Password'), 'hunter2{Enter}')
    expect(onResolve).toHaveBeenCalledWith('hunter2')
  })

  it('Cancel gives up', async () => {
    const onResolve = vi.fn()
    render(<WorldPasswordDialog request={REQ} onResolve={onResolve} />)
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onResolve).toHaveBeenCalledWith(null)
  })
})
