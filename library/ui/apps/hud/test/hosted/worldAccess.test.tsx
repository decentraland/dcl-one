import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderSession, enterAsGuest } from '../harness'
import { WorldDeniedDialog, WorldPasswordDialog, openWorldDeniedDialog, openWorldPasswordDialog } from '../../features/worldAccess/WorldPasswordDialog'
import { LINK_JUMP_ORDER, linkJumps } from '../../features/worldAccess/linkJumps'
import { PopupHost, closeTopPopup, resetPopups } from '../../design'
import { DEFAULT_REALM } from '@hud-host'
import type { WorldAccessDeniedMessage, WorldPasswordRequestMessage } from '@explorer-core/engine/protocol'

const { returnToLobby } = vi.hoisted(() => ({ returnToLobby: vi.fn() }))
vi.mock('../../features/gate/returnToLobby', () => ({ returnToLobby }))

const REQ: WorldPasswordRequestMessage = { kind: 'worldPasswordRequest', world: 'secret-garden.dcl.eth' }
const LINK_REQ: WorldPasswordRequestMessage = { ...REQ, link: true }
const DENIED: WorldAccessDeniedMessage = {
  kind: 'worldAccessDenied',
  world: 'club.dcl.eth',
  reason: "you are not on this world's access list",
  inviteOnly: true,
  link: true
}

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

  it("a link's refusal is held, and a new prompt replaces it", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(DENIED)
    expect(h.session().worldPassword.denied).toMatchObject({ world: 'club.dcl.eth', inviteOnly: true })
    h.driver.emit(LINK_REQ)
    expect(h.session().worldPassword.denied).toBeNull()
    expect(h.session().worldPassword.pending).toMatchObject({ link: true })
  })

  it("signing out drops the session's refusal and prompt", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit(DENIED)
    act(() => h.session().logout())
    expect(h.session().worldPassword.denied).toBeNull()
    await enterAsGuest(h)
    h.driver.emit(LINK_REQ)
    act(() => h.session().logout())
    expect(h.session().worldPassword.pending).toBeNull()
    // a check that ends after the sign-out opens nothing over the sign-in
    h.driver.emit(DENIED)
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

  it("a link's prompt blocks: Escape and the scrim leave it open, unanswered", async () => {
    resetPopups()
    render(<PopupHost />)
    const resolve = vi.fn()
    act(() => void openWorldPasswordDialog(LINK_REQ, resolve, ['lobby', 'genesis'], vi.fn()))
    act(() => closeTopPopup())
    await userEvent.click(screen.getByRole('dialog', { name: 'World password' }).parentElement!)
    expect(screen.getByRole('dialog', { name: 'World password' })).toBeInTheDocument()
    expect(resolve).not.toHaveBeenCalled()
    act(() => resetPopups())
  })

  it("a link's refusal blocks, and opens nothing without a jump to offer", () => {
    resetPopups()
    render(<PopupHost />)
    act(() => void openWorldDeniedDialog(DENIED, [], vi.fn()))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    act(() => void openWorldDeniedDialog(DENIED, ['genesis'], vi.fn()))
    act(() => closeTopPopup())
    expect(screen.getByRole('alertdialog', { name: 'World access denied' })).toBeInTheDocument()
    act(() => resetPopups())
  })
})

describe('world access exit', () => {
  it('the card leaves before the popup goes, and at once under reduced motion', () => {
    vi.useFakeTimers()
    for (const reduce of [false, true]) {
      resetPopups()
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query.includes('reduce'), media: query }))
      render(<PopupHost />)
      let close = (): void => {}
      act(() => void (close = openWorldPasswordDialog(REQ, vi.fn())))
      act(() => close())
      const card = screen.queryByRole('dialog', { name: 'World password' })
      if (reduce) expect(card).toBeNull()
      else {
        expect(card?.className).toMatch(/leaving/)
        act(() => void vi.advanceTimersByTime(140))
        expect(screen.queryByRole('dialog', { name: 'World password' })).toBeNull()
      }
      cleanup()
    }
    // Escape gives up at once, and the leaving card takes no more input
    resetPopups()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query }))
    render(<PopupHost />)
    const resolve = vi.fn()
    act(() => void openWorldPasswordDialog(REQ, resolve))
    act(() => closeTopPopup())
    expect(resolve).toHaveBeenCalledWith(null)
    expect(screen.getByRole('dialog', { name: 'World password', hidden: true })).toHaveAttribute('inert')
    act(() => void vi.advanceTimersByTime(140))
    cleanup()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
})

describe('link jumps', () => {
  it('offer the Lobby first, then Genesis Plaza, and the desktop engine only Genesis Plaza', () => {
    expect(LINK_JUMP_ORDER).toEqual(['lobby', 'genesis'])
    expect(linkJumps(false)).toEqual(['lobby', 'genesis'])
    expect(linkJumps(true)).toEqual(['genesis'])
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

  it('Cancel gives up, and an explorer travel offers no jumps', async () => {
    const onResolve = vi.fn()
    render(<WorldPasswordDialog request={REQ} onResolve={onResolve} jumps={['lobby', 'genesis']} onJump={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /^Jump to/ })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onResolve).toHaveBeenCalledWith(null)
  })

  it("a link's prompt offers its jumps in order instead of Cancel, and a jump disables the rest", async () => {
    const onResolve = vi.fn()
    const onJump = vi.fn()
    render(<WorldPasswordDialog request={{ ...LINK_REQ, error: 'Incorrect password' }} onResolve={onResolve} jumps={['lobby', 'genesis']} onJump={onJump} />)
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(screen.getAllByRole('button', { name: /^Jump to/ }).map((b) => b.textContent)).toEqual(['Jump to Lobby', 'Jump to Genesis Plaza'])
    await userEvent.type(screen.getByLabelText('Password'), 'wrong')
    await userEvent.click(screen.getByRole('button', { name: 'Jump to Genesis Plaza' }))
    expect(onJump).toHaveBeenCalledWith('genesis')
    expect(screen.getByRole('button', { name: 'Jump to Lobby' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Enter' })).toBeDisabled()
    expect(onResolve).not.toHaveBeenCalled()
  })

  it("a link's prompt with the order swapped follows it", () => {
    render(<WorldPasswordDialog request={LINK_REQ} onResolve={vi.fn()} jumps={['genesis', 'lobby']} onJump={vi.fn()} />)
    expect(screen.getAllByRole('button', { name: /^Jump to/ }).map((b) => b.textContent)).toEqual(['Jump to Genesis Plaza', 'Jump to Lobby'])
  })
})

describe('WorldDeniedDialog', () => {
  it('an invite-only refusal offers one jump, the first of the order', async () => {
    const onJump = vi.fn()
    render(<WorldDeniedDialog denial={DENIED} jump="lobby" onJump={onJump} />)
    expect(screen.getByText('club.dcl.eth').parentElement).toHaveTextContent('club.dcl.eth is invite only')
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Jump to Lobby'])
    await userEvent.click(screen.getByRole('button', { name: 'Jump to Lobby' }))
    expect(onJump).toHaveBeenCalledWith('lobby')
    expect(screen.getByRole('button', { name: 'Jump to Lobby' })).toBeDisabled()
  })

  it('a failed check says why', () => {
    render(<WorldDeniedDialog denial={{ ...DENIED, inviteOnly: false, reason: "couldn't check who may enter" }} jump="genesis" onJump={vi.fn()} />)
    expect(screen.getByText("couldn't check who may enter")).toBeInTheDocument()
  })
})

describe('world access motion', () => {
  const css = readFileSync(join(__dirname, '../../features/worldAccess/WorldPasswordDialog.module.css'), 'utf8')
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))

  it('animates the card, the refusal reason and the disabled buttons', () => {
    expect(css).toMatch(/\.modal \{\s*animation: cardIn/)
    expect(css).toMatch(/\.modal\.leaving \{\s*animation: cardOut/)
    expect(css).toMatch(/\.error \{\s*animation: reasonIn/)
    expect(css).toMatch(/\.more button \{\s*transition: opacity/)
  })

  it('turns every animation off under reduced motion', () => {
    expect(reduced).toMatch(/\.modal,\s*\.modal\.leaving,\s*\.error \{\s*animation: none/)
    expect(reduced).toMatch(/\.more button \{\s*transition: none/)
  })
})
