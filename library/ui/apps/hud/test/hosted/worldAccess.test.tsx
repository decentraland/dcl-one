import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FakeDriver, renderSession, enterAsGuest } from '../harness'
import { WorldDeniedDialog, WorldPasswordDialog, openWorldDeniedDialog, openWorldPasswordDialog, useWorldDeniedCard, useWorldPasswordCard } from '../../features/worldAccess/WorldPasswordDialog'
import type { WorldPasswordPrompt } from '../../features/session/useEngineSession'
import { LINK_JUMP_ORDER, linkJumps } from '../../features/worldAccess/linkJumps'
import { PopupHost, closeTopPopup, resetPopups } from '../../design'
import { DEFAULT_REALM } from '@hud-host'
import { PLATFORM_BANNED_REFUSAL, type WorldAccessDeniedMessage, type WorldPasswordRequestMessage } from '@explorer-core/engine/protocol'

const { returnToLobby } = vi.hoisted(() => ({ returnToLobby: vi.fn() }))
vi.mock('../../features/gate/returnToLobby', () => ({ returnToLobby }))

const REQ: WorldPasswordRequestMessage = { kind: 'worldPasswordRequest', world: 'secret-garden.dcl.eth' }
const PASSWORD_TITLE = 'secret-garden.dcl.eth is password-protected.'
const LINK_REQ: WorldPasswordRequestMessage = { ...REQ, link: true }
const DENIED: WorldAccessDeniedMessage = {
  kind: 'worldAccessDenied',
  world: 'club.dcl.eth',
  reason: "you are not on this world's access list",
  inviteOnly: true,
  link: true
}

const REFUSED: WorldAccessDeniedMessage = { ...DENIED, inviteOnly: false, reason: "couldn't check who may enter" }
const INVITATION_ERROR = `🔴 Error: ${DENIED.reason}`

// DOMAIN: world access — the engine's password prompt for a protected world is held, and the
// player's answer is posted back.
describe('world access domain', () => {
  it('holds an incoming password prompt', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    expect(h.session().worldPassword.pending).toMatchObject({ world: 'secret-garden.dcl.eth' })
  })

  it('answering posts the password and holds the prompt while the engine checks it', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('hunter2'))
    expect(h.driver.last('worldPasswordResolve')).toEqual({ kind: 'worldPasswordResolve', password: 'hunter2' })
    expect(h.session().worldPassword.pending).toMatchObject({ world: 'secret-garden.dcl.eth', checking: true })
  })

  it('a second answer while the first is checked is dropped', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('hunter2'))
    act(() => h.session().worldPassword.resolve('again'))
    expect(h.driver.sentOf('worldPasswordResolve')).toEqual([{ kind: 'worldPasswordResolve', password: 'hunter2' }])
  })

  it('a refused answer comes back as the same prompt with the reason', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('wrong'))
    h.driver.emit({ ...REQ, error: 'Incorrect password. Please try again.' })
    expect(h.session().worldPassword.pending).toEqual({ ...REQ, error: 'Incorrect password. Please try again.', ask: 1 })
    // a fresh ask is a new one
    h.driver.emit(REQ)
    expect(h.session().worldPassword.pending).toEqual({ ...REQ, ask: 2 })
  })

  it("the engine's withdrawal after a check closes the prompt: the answer was accepted", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('open-sesame'))
    h.driver.emit({ kind: 'worldPasswordWithdrawn' })
    expect(h.session().worldPassword.pending).toBeNull()
  })

  it.each([
    ['a travel result', { kind: 'travelResult', travelId: 1, realm: 'elsewhere', ok: true }],
    ['a realm snapshot', { kind: 'realmInfo', realm: 'elsewhere', satelliteView: null }]
  ] as const)('%s while an answer is checked leaves the prompt to the engine', async (_, msg) => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('wrong'))
    h.driver.emit(msg)
    expect(h.session().worldPassword.pending).toMatchObject({ world: 'secret-garden.dcl.eth', checking: true })
  })

  it('giving up posts a null password', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve(null))
    expect(h.driver.last('worldPasswordResolve')).toEqual({ kind: 'worldPasswordResolve', password: null })
  })

  it('keeps the check active if the player tries to give up', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('wrong'))
    act(() => h.session().worldPassword.resolve(null))
    expect(h.session().worldPassword.pending).toMatchObject({ checking: true })
    expect(h.driver.sentOf('worldPasswordResolve')).toEqual([{ kind: 'worldPasswordResolve', password: 'wrong' }])
    h.driver.emit({ ...REQ, error: 'Incorrect password. Please try again.' })
    expect(h.session().worldPassword.pending).toMatchObject({ error: 'Incorrect password. Please try again.' })
  })

  it('arrival at the checked World closes the prompt even without a withdrawal', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().map.changeRealm(REQ.world))
    h.driver.emit(REQ)
    act(() => h.session().worldPassword.resolve('correct'))
    h.driver.emit({ kind: 'travelResult', travelId: h.driver.last('changeRealm')!.travelId!, realm: REQ.world, ok: true })
    expect(h.session().worldPassword.pending).toBeNull()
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
    h.driver.emit({ ...REQ, error: 'Incorrect password. Please try again.' })
    expect(h.session().worldPassword.pending).toMatchObject({ error: 'Incorrect password. Please try again.' })
  })

  it('a prompt for a newer travel replaces the unanswered one', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REQ)
    h.driver.emit({ ...REQ, world: 'other.dcl.eth' })
    expect(h.session().worldPassword.pending).toMatchObject({ world: 'other.dcl.eth' })
    expect(h.driver.last('worldPasswordResolve')).toBeUndefined()
  })

  it("a link's refusal is held, and a new prompt replaces it", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REFUSED)
    expect(h.session().worldPassword.denied).toMatchObject({ world: 'club.dcl.eth', inviteOnly: false })
    h.driver.emit(LINK_REQ)
    expect(h.session().worldPassword.denied).toBeNull()
    expect(h.session().worldPassword.pending).toMatchObject({ link: true })
  })

  it("reports a boot link's invite-only refusal in chat while the engine redirects", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(DENIED)
    expect(h.session().worldPassword.denied).toBeNull()
    expect(h.session().chat.messages).toContainEqual(expect.objectContaining({ message: INVITATION_ERROR }))
    expect(h.driver.sentOf('teleport')).toHaveLength(0)
  })

  it("signing out drops the session's refusal and prompt", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(REFUSED)
    act(() => h.session().logout())
    expect(h.session().worldPassword.denied).toBeNull()
    await enterAsGuest(h)
    h.driver.emit(LINK_REQ)
    act(() => h.session().logout())
    expect(h.session().worldPassword.pending).toBeNull()
    // a check that ends after the sign-out opens nothing over the sign-in
    h.driver.emit(REFUSED)
    h.driver.emit(LINK_REQ)
    expect(h.session().worldPassword.denied).toBeNull()
    expect(h.session().worldPassword.pending).toBeNull()
  })

  it("an explorer travel's refusal opens no denial: the player stays where they were", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit({ ...DENIED, link: false })
    expect(h.session().worldPassword.denied).toBeNull()
  })

  it('jumping to Genesis Plaza travels to its parcel, and jumping to the Lobby returns there', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().worldPassword.jump('genesis'))
    expect(h.driver.last('teleport')).toMatchObject({ kind: 'teleport', realm: DEFAULT_REALM, x: 0, y: 0 })
    expect(returnToLobby).not.toHaveBeenCalled()
    act(() => h.session().worldPassword.jump('lobby'))
    expect(returnToLobby).toHaveBeenCalledOnce()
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

// A link's travel that fails while the engine asks for another world's password.
describe("a failed link travel and another world's prompt", () => {
  async function linkTravel(): Promise<{ h: ReturnType<typeof renderSession>; travelId: number }> {
    const driver = new FakeDriver()
    driver.welcome = null
    const h = renderSession({ userId: null }, driver)
    await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.driver.sentOf('getWelcome')).toHaveLength(1))
    h.driver.emit({ kind: 'welcome', terms: true, newProfile: false })
    h.driver.emit({ kind: 'welcomeAccepted', ok: true })
    await waitFor(() => expect(h.driver.last('changeRealm')).toMatchObject({ realm: 'club.dcl.eth' }))
    return { h, travelId: h.driver.last('changeRealm')!.travelId! }
  }
  const withLink = async (run: () => Promise<void>): Promise<void> => {
    const url = new URL(location.href)
    history.replaceState(null, '', '/?realm=club.dcl.eth')
    try {
      await run()
    } finally {
      history.replaceState(null, '', url.pathname + url.search)
    }
  }

  it('leaves the other prompt open and offers no denial', () =>
    withLink(async () => {
      const { h, travelId } = await linkTravel()
      h.driver.emit({ ...REQ, world: 'other.dcl.eth' })
      h.driver.emit({ kind: 'travelResult', travelId, realm: 'club.dcl.eth', ok: false, message: 'superseded' })
      expect(h.session().worldPassword.pending).toMatchObject({ world: 'other.dcl.eth' })
      expect(h.session().worldPassword.denied).toBeNull()
    }))

  it("replaces the link's own prompt with the denial", () =>
    withLink(async () => {
      const { h, travelId } = await linkTravel()
      h.driver.emit({ ...REQ, world: 'club.dcl.eth' })
      h.driver.emit({ kind: 'travelResult', travelId, realm: 'club.dcl.eth', ok: false, message: 'boom' })
      await waitFor(() => expect(h.session().worldPassword.denied).toMatchObject({ world: 'club.dcl.eth', reason: 'boom' }))
      expect(h.session().worldPassword.pending).toBeNull()
    }))

  it.each(['denial first', 'travel result first', 'late denial'] as const)('opens one refusal card with %s', (order) =>
    withLink(async () => {
      resetPopups()
      const { h, travelId } = await linkTravel()
      const refusal = { ...REFUSED, link: false }
      const result = { kind: 'travelResult', travelId, realm: REFUSED.world, ok: false, message: REFUSED.reason } as const
      // Read the session again on each message, just as App does on its own render.
      function Refusal(): null {
        useWorldDeniedCard(h.session().worldPassword.denied, ['genesis', 'lobby'], h.session().worldPassword.jump)
        return null
      }
      const view = render(<><PopupHost /><Refusal /></>)
      const refresh = () => view.rerender(<><PopupHost /><Refusal /></>)
      try {
        if (order === 'denial first') h.driver.emit(refusal)
        else h.driver.emit(result)
        if (order === 'late denial') await waitFor(() => expect(h.session().worldPassword.denied).not.toBeNull())
        refresh()
        const first = screen.queryByRole('alertdialog')
        if (order === 'travel result first') expect(first).toBeNull()
        else expect(first).toBeInTheDocument()
        const focus = screen.queryByRole('button', { name: 'Jump to Lobby' })

        h.driver.emit(order === 'denial first' ? result : refusal)
        refresh()
        const dialog = screen.getByRole('alertdialog', { name: "club.dcl.eth couldn't be entered." })
        expect(screen.getAllByRole('alertdialog', { hidden: true })).toEqual([dialog])
        if (first != null) {
          expect(dialog).toBe(first)
          expect(focus).toHaveFocus()
        }
      } finally {
        view.unmount()
        resetPopups()
      }
    }))

  it.each(['denial first', 'travel result first'] as const)('redirects a refused link to main once with %s', (order) =>
    withLink(async () => {
      const { h, travelId } = await linkTravel()
      const refusal = { ...DENIED, link: false }
      const result = { kind: 'travelResult', travelId, realm: DENIED.world, ok: false, message: DENIED.reason } as const
      h.driver.emit(order === 'denial first' ? refusal : result)
      h.driver.emit(order === 'denial first' ? result : refusal)
      expect(h.driver.sentOf('teleport')).toEqual([
        expect.objectContaining({ realm: DEFAULT_REALM, x: 0, y: 0 })
      ])
      expect(h.session().worldPassword.denied).toBeNull()
      expect(h.session().chat.messages.filter(({ message }) => message === INVITATION_ERROR)).toHaveLength(1)
    }))

  it('clears the link password prompt after arriving in Genesis without a withdrawal', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(LINK_REQ)
    act(() => h.session().worldPassword.jump('genesis'))
    h.driver.emit({ kind: 'travelResult', travelId: h.driver.last('teleport')!.travelId!, realm: DEFAULT_REALM, ok: true })
    expect(h.session().worldPassword.pending).toBeNull()
  })

  it('reports a platform ban and recovers the exit choices if the jump was refused', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(LINK_REQ)
    act(() => h.session().worldPassword.jump('genesis'))
    h.driver.emit({
      kind: 'travelResult',
      travelId: h.driver.last('teleport')!.travelId!,
      realm: DEFAULT_REALM,
      ok: false,
      message: PLATFORM_BANNED_REFUSAL
    })
    expect(h.session().platformBan.travelRefused).toBe(true)
    expect(h.session().worldPassword.pending).toBeNull()
    expect(h.session().worldPassword.denied).toMatchObject({ world: REQ.world, reason: expect.stringContaining(PLATFORM_BANNED_REFUSAL) })
  })

  it.each(['password', 'refusal'] as const)('offers another jump when Genesis fails from the link %s card', async (card) => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(card === 'password' ? LINK_REQ : REFUSED)
    act(() => h.session().worldPassword.jump('genesis'))
    h.driver.emit({
      kind: 'travelResult',
      travelId: h.driver.last('teleport')!.travelId!,
      realm: DEFAULT_REALM,
      ok: false,
      message: 'Destination unavailable'
    })
    expect(h.session().worldPassword.pending).toBeNull()
    expect(h.session().worldPassword.denied).toMatchObject({
      world: card === 'password' ? REQ.world : DENIED.world,
      reason: expect.stringContaining('Destination unavailable')
    })
  })

})

describe('openWorldPasswordDialog', () => {
  it('closing through the handle is not an answer', () => {
    resetPopups()
    const resolve = vi.fn()
    const { close } = openWorldPasswordDialog(REQ, resolve)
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

  it("a link's prompt blocks: Escape and the scrim leave it open, unanswered", async () => {
    resetPopups()
    render(<PopupHost />)
    const resolve = vi.fn()
    act(() => void openWorldPasswordDialog(LINK_REQ, resolve, ['genesis', 'lobby'], vi.fn()))
    act(() => closeTopPopup())
    await userEvent.click(screen.getByRole('dialog', { name: PASSWORD_TITLE }).parentElement!)
    expect(screen.getByRole('dialog', { name: PASSWORD_TITLE })).toBeInTheDocument()
    expect(resolve).not.toHaveBeenCalled()
    act(() => resetPopups())
  })

  it("a link's refusal blocks, and opens nothing without a jump to offer", () => {
    resetPopups()
    render(<PopupHost />)
    act(() => void openWorldDeniedDialog(REFUSED, [], vi.fn()))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    act(() => void openWorldDeniedDialog(REFUSED, ['genesis'], vi.fn()))
    act(() => closeTopPopup())
    expect(screen.getByRole('alertdialog', { name: "club.dcl.eth couldn't be entered." })).toBeInTheDocument()
    act(() => resetPopups())
  })
})

// A wrong password keeps the card: the reason shows on the field, and Enter waits for an edit.
describe('a wrong password', () => {
  const WRONG = 'Incorrect password. Please try again.'
  const open = (request: WorldPasswordRequestMessage, resolve = vi.fn()) => {
    resetPopups()
    render(<PopupHost />)
    let card!: ReturnType<typeof openWorldPasswordDialog>
    act(() => void (card = openWorldPasswordDialog(request, resolve, request.link === true ? ['genesis', 'lobby'] : [], vi.fn())))
    return { card, resolve }
  }
  const field = (): HTMLElement => screen.getByLabelText('Password')
  const enter = (): HTMLElement => screen.getByRole('button', { name: 'Continue' })
  // the engine checks the answer, then re-asks with the reason
  const refuse = (card: ReturnType<typeof openWorldPasswordDialog>, request: WorldPasswordRequestMessage): void => {
    act(() => card.update({ ...request, checking: true }))
    act(() => card.update({ ...request, error: WRONG }))
  }

  it.each([
    ['an explorer travel', REQ],
    ['a link', LINK_REQ]
  ])('on %s keeps the same card, shows the reason on the field and disables Continue', async (_, request) => {
    const { card, resolve } = open(request)
    const dialog = screen.getByRole('dialog', { name: PASSWORD_TITLE })
    await userEvent.type(field(), 'wrong{Enter}')
    expect(resolve).toHaveBeenCalledWith('wrong')
    // checked: the card stays, with nothing more to send
    act(() => card.update({ ...request, checking: true }))
    expect(screen.getByRole('dialog', { name: PASSWORD_TITLE })).toBe(dialog)
    expect(field()).toHaveAttribute('readonly')
    expect(enter()).toBeDisabled()
    act(() => card.update({ ...request, error: WRONG }))
    expect(screen.getByRole('dialog', { name: PASSWORD_TITLE })).toBe(dialog)
    expect(screen.getByRole('alert')).toHaveTextContent(WRONG)
    expect(field()).toHaveAttribute('aria-invalid', 'true')
    expect(field()).toHaveAccessibleDescription(WRONG)
    expect(field()).toHaveValue('wrong')
    expect(field()).not.toHaveAttribute('readonly')
    expect(enter()).toBeDisabled()
    expect(resolve).toHaveBeenCalledOnce()
    act(() => resetPopups())
  })

  it('keeps Continue off while the value is unchanged, and an edit clears the reason and turns it on', async () => {
    const { card, resolve } = open(REQ)
    await userEvent.type(field(), 'wrong{Enter}')
    refuse(card, REQ)
    const describedBy = field().getAttribute('aria-describedby')!
    await userEvent.type(field(), '{Enter}')
    expect(resolve).toHaveBeenCalledOnce()
    await userEvent.type(field(), '!')
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(field()).not.toHaveAttribute('aria-invalid')
    expect(field()).not.toHaveAttribute('aria-describedby')
    expect(enter()).toBeEnabled()
    // the reason's line stays laid out, unmarked, to shrink away
    const line = document.getElementById(describedBy)!.closest('[aria-hidden="true"]')
    expect(line).toHaveTextContent(WRONG)
    expect(line).not.toHaveAttribute('data-shown')
    act(() => resetPopups())
  })

  it('an emptied field clears the reason and keeps Continue off', async () => {
    const { card } = open(REQ)
    await userEvent.type(field(), 'wrong{Enter}')
    refuse(card, REQ)
    await userEvent.clear(field())
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(enter()).toBeDisabled()
    act(() => resetPopups())
  })

  it('a second refusal shows its reason again', async () => {
    const { card } = open(REQ)
    await userEvent.type(field(), 'wrong{Enter}')
    refuse(card, REQ)
    await userEvent.type(field(), '2{Enter}')
    refuse(card, REQ)
    expect(screen.getByRole('alert')).toHaveTextContent(WRONG)
    expect(enter()).toBeDisabled()
    act(() => resetPopups())
  })

  it('the correct password after a refusal is sent from the same card', async () => {
    const { card, resolve } = open(REQ)
    await userEvent.type(field(), 'wrong{Enter}')
    refuse(card, REQ)
    await userEvent.clear(field())
    await userEvent.type(field(), 'open-sesame{Enter}')
    expect(resolve).toHaveBeenLastCalledWith('open-sesame')
    expect(resolve).toHaveBeenCalledTimes(2)
    act(() => resetPopups())
  })

  it('keeps Cancel, Escape and the backdrop from dismissing an answer being checked', async () => {
    const { card, resolve } = open(REQ)
    await userEvent.type(field(), 'correct{Enter}')
    act(() => card.update({ ...REQ, checking: true }))
    const dialog = screen.getByRole('dialog', { name: PASSWORD_TITLE })
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    act(() => closeTopPopup())
    await userEvent.click(dialog.parentElement!)
    expect(dialog).toBeInTheDocument()
    expect(resolve).toHaveBeenCalledOnce()
    act(() => resetPopups())
  })

  it('Escape after a refusal still gives up an explorer travel, once', async () => {
    const { card, resolve } = open(REQ)
    await userEvent.type(field(), 'wrong{Enter}')
    refuse(card, REQ)
    act(() => closeTopPopup())
    expect(resolve).toHaveBeenLastCalledWith(null)
    act(() => closeTopPopup())
    expect(resolve).toHaveBeenCalledTimes(2)
    act(() => resetPopups())
  })

  it("Escape after a refusal leaves a link's card open, unanswered", async () => {
    const { card, resolve } = open(LINK_REQ)
    await userEvent.type(field(), 'wrong{Enter}')
    refuse(card, LINK_REQ)
    act(() => closeTopPopup())
    expect(screen.getByRole('dialog', { name: PASSWORD_TITLE })).toBeInTheDocument()
    expect(resolve).toHaveBeenCalledOnce()
    expect(screen.getAllByRole('button', { name: /^Jump to/ }).map((b) => b.textContent)).toEqual(['Jump to Genesis Plaza', 'Jump to Lobby'])
    expect(screen.getByRole('button', { name: 'Jump to Lobby' })).toBeEnabled()
    act(() => resetPopups())
  })

  it('an update to the same request changes nothing', async () => {
    const { card } = open(REQ)
    await userEvent.type(field(), 'wrong{Enter}')
    refuse(card, REQ)
    await userEvent.type(field(), '!')
    act(() => card.update({ ...REQ, checking: false }))
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(enter()).toBeEnabled()
    act(() => resetPopups())
  })
})

// The HUD's wiring: one card per ask, updated in place through its check and re-asks.
describe('useWorldPasswordCard', () => {
  it('keeps one card from the answer to the refusal, and opens a fresh one for a fresh ask', async () => {
    resetPopups()
    render(<PopupHost />)
    const resolve = vi.fn()
    const { rerender, unmount } = renderHook(({ prompt }: { prompt: WorldPasswordPrompt | null }) => useWorldPasswordCard(prompt, resolve, ['genesis', 'lobby'], vi.fn()), {
      initialProps: { prompt: { ...LINK_REQ, ask: 1 } as WorldPasswordPrompt | null }
    })
    const card = screen.getByRole('dialog', { name: PASSWORD_TITLE })
    const input = screen.getByLabelText('Password')
    await userEvent.type(input, 'wrong{Enter}')
    expect(resolve).toHaveBeenCalledWith('wrong')
    rerender({ prompt: { ...LINK_REQ, ask: 1, checking: true } })
    rerender({ prompt: { ...LINK_REQ, ask: 1, error: 'Incorrect password. Please try again.' } })
    expect(screen.getByRole('dialog', { name: PASSWORD_TITLE })).toBe(card)
    expect(screen.getByLabelText('Password')).toBe(input)
    expect(screen.getByRole('alert')).toHaveTextContent('Incorrect password. Please try again.')
    // a jump, then a fresh ask of the same world: a fresh card, its actions live again
    await userEvent.click(screen.getByRole('button', { name: 'Jump to Genesis Plaza' }))
    expect(screen.getByRole('button', { name: 'Jump to Lobby' })).toBeDisabled()
    rerender({ prompt: { ...LINK_REQ, ask: 2 } })
    await waitFor(() => expect(screen.getAllByRole('dialog', { name: PASSWORD_TITLE, hidden: true }).at(-1)).not.toBe(card))
    const fresh = screen.getAllByRole('dialog', { name: PASSWORD_TITLE, hidden: true }).at(-1)!
    expect(within(fresh).getByRole('button', { name: 'Jump to Lobby', hidden: true })).toBeEnabled()
    rerender({ prompt: null })
    unmount()
    act(() => resetPopups())
  })
})

describe('world access exit', () => {
  it.each([false, true])('keeps a leaving card inert until its animation ends, reduced motion = %s', async (reduce) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query.includes('reduce'), media: query }))
    resetPopups()
    render(<PopupHost />)
    const resolve = vi.fn()
    try {
      act(() => void openWorldPasswordDialog(REQ, resolve))
      const card = screen.getByRole('dialog', { name: PASSWORD_TITLE })
      let finish!: () => void
      const finished = new Promise<void>((done) => { finish = done })
      Object.defineProperty(card, 'getAnimations', { value: () => [{ finished }] })
      act(() => closeTopPopup())
      expect(resolve).toHaveBeenCalledOnce()
      expect(resolve).toHaveBeenCalledWith(null)
      if (reduce) {
        expect(card).not.toBeInTheDocument()
      } else {
        expect(card).toHaveAttribute('inert')
        expect(card.className).toMatch(/leaving/)
        await act(async () => finish())
        expect(card).not.toBeInTheDocument()
      }
    } finally {
      cleanup()
      vi.unstubAllGlobals()
    }
  })
})

describe('link jumps', () => {
  it('offer Genesis Plaza first, then the Lobby, and the desktop engine only Genesis Plaza', () => {
    expect(LINK_JUMP_ORDER).toEqual(['genesis', 'lobby'])
    expect(linkJumps(false)).toEqual(['genesis', 'lobby'])
    expect(linkJumps(true)).toEqual(['genesis'])
  })
})

describe('WorldPasswordDialog', () => {
  // Design's World access modal: the buttons a player can press, in order, the reveal aside
  const actions = (): string[] =>
    screen
      .getAllByRole('button')
      .map((b) => b.textContent ?? '')
      .filter((name) => name !== '')

  it('names the world, titles the field and shows the refusal reason', () => {
    render(<WorldPasswordDialog request={{ ...REQ, error: 'Incorrect password. Please try again.' }} onResolve={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'secret-garden.dcl.eth is password-protected.' })).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toHaveAttribute('placeholder', 'Enter your password')
    expect(screen.getByText('Password', { selector: 'label' })).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('Incorrect password. Please try again.')
    expect(screen.getByLabelText('Password').parentElement).toHaveAttribute('data-invalid', 'true')
  })

  it('reveals the typed password on request', async () => {
    render(<WorldPasswordDialog request={REQ} onResolve={vi.fn()} />)
    await userEvent.type(screen.getByLabelText('Password'), 'hunter2')
    await userEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'text')
  })

  it('Enter submits the typed password', async () => {
    const onResolve = vi.fn()
    render(<WorldPasswordDialog request={REQ} onResolve={onResolve} />)
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Password'), 'hunter2{Enter}')
    expect(onResolve).toHaveBeenCalledWith('hunter2')
  })

  it('Cancel gives up, beside Continue, and an explorer travel offers no jumps', async () => {
    const onResolve = vi.fn()
    render(<WorldPasswordDialog request={REQ} onResolve={onResolve} jumps={['genesis', 'lobby']} onJump={vi.fn()} />)
    expect(actions()).toEqual(['Cancel', 'Continue'])
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onResolve).toHaveBeenCalledWith(null)
  })

  it("a link's prompt offers Continue, then its jumps in order instead of Cancel, and a jump disables the rest", async () => {
    const onResolve = vi.fn()
    const onJump = vi.fn()
    render(<WorldPasswordDialog request={{ ...LINK_REQ, error: 'Incorrect password. Please try again.' }} onResolve={onResolve} jumps={['genesis', 'lobby']} onJump={onJump} />)
    expect(actions()).toEqual(['Continue', 'Jump to Genesis Plaza', 'Jump to Lobby'])
    await userEvent.type(screen.getByLabelText('Password'), 'wrong')
    await userEvent.click(screen.getByRole('button', { name: 'Jump to Genesis Plaza' }))
    expect(onJump).toHaveBeenCalledWith('genesis')
    expect(screen.getByRole('button', { name: 'Jump to Lobby' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    expect(onResolve).not.toHaveBeenCalled()
  })

  it("a desktop link's prompt offers Genesis Plaza alone under Continue", () => {
    render(<WorldPasswordDialog request={LINK_REQ} onResolve={vi.fn()} jumps={linkJumps(true)} onJump={vi.fn()} />)
    expect(actions()).toEqual(['Continue', 'Jump to Genesis Plaza'])
  })

  it("a link's prompt with the order swapped follows it", () => {
    render(<WorldPasswordDialog request={LINK_REQ} onResolve={vi.fn()} jumps={['lobby', 'genesis']} onJump={vi.fn()} />)
    expect(screen.getAllByRole('button', { name: /^Jump to/ }).map((b) => b.textContent)).toEqual(['Jump to Lobby', 'Jump to Genesis Plaza'])
  })
})

describe('WorldDeniedDialog', () => {
  it('a refusal offers the jumps in order, the last the main one', async () => {
    const onJump = vi.fn()
    render(<WorldDeniedDialog denial={REFUSED} jumps={['genesis', 'lobby']} onJump={onJump} />)
    expect(screen.getByRole('heading', { name: "club.dcl.eth couldn't be entered." })).toBeInTheDocument()
    const buttons = screen.getAllByRole('button')
    expect(buttons.map((b) => [b.textContent, b.getAttribute('data-variant')])).toEqual([
      ['Jump to Genesis Plaza', 'dark'],
      ['Jump to Lobby', 'primary']
    ])
    await userEvent.click(screen.getByRole('button', { name: 'Jump to Lobby' }))
    expect(onJump).toHaveBeenCalledWith('lobby')
    expect(screen.getByRole('button', { name: 'Jump to Lobby' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Jump to Genesis Plaza' })).toBeDisabled()
  })

  it('on the desktop, offers Genesis Plaza alone as the main action', () => {
    render(<WorldDeniedDialog denial={REFUSED} jumps={linkJumps(true)} onJump={vi.fn()} />)
    expect(screen.getAllByRole('button').map((b) => [b.textContent, b.getAttribute('data-variant')])).toEqual([['Jump to Genesis Plaza', 'primary']])
  })

  it('a failed check is named by its title and described by its reason', () => {
    render(<WorldDeniedDialog denial={{ ...DENIED, inviteOnly: false, reason: "couldn't check who may enter" }} jumps={['genesis']} onJump={vi.fn()} />)
    expect(screen.getByRole('alertdialog', { name: "club.dcl.eth couldn't be entered." })).toHaveAccessibleDescription("couldn't check who may enter")
  })
})

// The popup layer's focus trap focuses the card on open: it lands on the control Design starts on.
describe('world access focus', () => {
  it("opens the password card with the field focused, and a link's refusal on its main jump", () => {
    resetPopups()
    render(<PopupHost />)
    act(() => void openWorldPasswordDialog(LINK_REQ, vi.fn(), ['genesis', 'lobby'], vi.fn()))
    expect(screen.getByLabelText('Password')).toHaveFocus()
    act(() => resetPopups())
    act(() => void openWorldDeniedDialog(REFUSED, ['genesis', 'lobby'], vi.fn()))
    expect(screen.getByRole('button', { name: 'Jump to Lobby' })).toHaveFocus()
    act(() => resetPopups())
  })
})

describe('world access motion', () => {
  const css = readFileSync(join(__dirname, '../../features/worldAccess/WorldPasswordDialog.module.css'), 'utf8')
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))

  it('animates the card, the refusal reason in and out, and the disabled buttons', () => {
    expect(css).toMatch(/\.modal \{\s*animation: cardIn/)
    expect(css).toMatch(/\.modal\.leaving \{\s*animation: cardOut/)
    expect(css).toMatch(/\.error \{\s*transition:\s*grid-template-rows [^;]*,\s*margin-top [^;]*,\s*opacity /)
    expect(css).toMatch(/\.error\[data-shown\] \{[^}]*grid-template-rows: 1fr;[^}]*opacity: 1;/)
    expect(css).toMatch(/\.actions button \{\s*transition: opacity/)
  })

  it('turns every animation off under reduced motion', () => {
    expect(reduced).toMatch(/\.modal,\s*\.modal\.leaving \{\s*animation: none/)
    expect(reduced).toMatch(/\.error,\s*\.actions button \{\s*transition: none/)
  })

  it('shows and hides the reason by its shown mark, whatever the motion', async () => {
    resetPopups()
    render(<PopupHost />)
    let card!: ReturnType<typeof openWorldPasswordDialog>
    act(() => void (card = openWorldPasswordDialog(REQ, vi.fn())))
    // the reason's line: the dialog's one hidden element besides the lock icon
    const line = (): Element => screen.getByRole('dialog', { name: PASSWORD_TITLE }).querySelector('div[aria-hidden="true"]')!
    expect(line()).not.toHaveAttribute('data-shown')
    await userEvent.type(screen.getByLabelText('Password'), 'wrong{Enter}')
    act(() => card.update({ ...REQ, error: 'Incorrect password. Please try again.' }))
    expect(line()).toHaveAttribute('data-shown')
    await userEvent.type(screen.getByLabelText('Password'), '!')
    expect(line()).not.toHaveAttribute('data-shown')
    act(() => resetPopups())
  })
})
