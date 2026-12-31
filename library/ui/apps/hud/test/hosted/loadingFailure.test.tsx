import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Destination } from '../../features/session/useEngineSession'

const { host, exitApplication, returnToLobby } = vi.hoisted(() => ({
  host: { native: false },
  exitApplication: vi.fn(),
  returnToLobby: vi.fn()
}))
vi.mock('@hud-host', async (original) => ({ ...(await original<object>()), isNativeHud: () => host.native }))
vi.mock('../../features/gate/exitApplication', () => ({ exitApplication }))
vi.mock('../../features/gate/returnToLobby', () => ({ returnToLobby }))
vi.mock('../../features/session/useEngineSession', async (original) =>
  (await import('../capturedSession')).capturingSession(await original())
)

const { PopupHost, closeTopPopup, resetPopups } = await import('../../design')
const { LoadingFailure } = await import('../../features/error/LoadingFailure')
const { LOADING_TIMEOUT_MS, loadingFailure, loadingScreenShown } = await import('@explorer-core/features/session/loadingFailure')

const idle = { connectionLost: false, probing: false, sessionEnded: false, rooms: [] }

beforeEach(() => {
  host.native = false
  exitApplication.mockReset()
  returnToLobby.mockReset()
})
afterEach(() => { act(resetPopups); vi.useRealTimers() })

// DOMAIN: the screens that end an entry, Session Ended and Connection Error.
describe('loading failure', () => {
  async function startEntry(dest: Destination) {
    host.native = true
    const { forgetSession, renderHud } = await import('../hudApp')
    onTestFinished(forgetSession)
    const h = renderHud()
    await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().phase).toBe('lobby'))
    await waitFor(() => expect(h.session().login.busy).toBe(false))
    vi.useFakeTimers()
    act(() => { h.session().pickDestination(dest) })
    expect(h.session().phase).toBe('entering')
    return h
  }

  function expectFullTimeout() {
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS - 1) })
    expect(screen.queryByRole('alertdialog', { name: 'Connection Error' })).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByRole('alertdialog', { name: 'Connection Error' })).toBeVisible()
  }

  it('gives the first entry a full timeout after a blocking platform ban lifts', async () => {
    const h = await startEntry(null)
    const ban = (banned: boolean) =>
      h.driver.emit({ kind: 'platformBan', ban: { banned, reason: '', customMessage: null, expiresAt: null } })
    ban(true)
    act(() => { vi.advanceTimersByTime(2 * LOADING_TIMEOUT_MS) })
    expect(screen.queryByRole('alertdialog', { name: 'Connection Error' })).toBeNull()
    ban(false)
    expectFullTimeout()
  }, 20_000)

  it('gives the first entry a full timeout after the player submits a World password', async () => {
    const world = 'secret-garden.dcl.eth'
    const h = await startEntry({ kind: 'world', realm: world })
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS - 1) })
    h.driver.emit({ kind: 'worldPasswordRequest', world })
    act(() => { vi.advanceTimersByTime(2 * LOADING_TIMEOUT_MS) })
    expect(screen.queryByRole('alertdialog', { name: 'Connection Error' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'test-only' } })
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }))
    expect(h.driver.last('worldPasswordResolve')).toEqual({ kind: 'worldPasswordResolve', password: 'test-only' })
    expectFullTimeout()
  }, 20_000)

  it('Session Ended comes first and only exits, and Escape does not close it', async () => {
    expect(loadingFailure({ sessionEnded: true, loadingTimedOut: true })).toBe('sessionEnded')
    render(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading state={{ ...idle, sessionEnded: true }} /></>)
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(screen.getByRole('alertdialog', { name: 'Session Ended' })).toBeVisible()
    expect(screen.getByText('Your Session was ended because your account logged from another location.')).toBeVisible()
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Exit Application'])
    act(closeTopPopup)
    expect(screen.getByRole('alertdialog', { name: 'Session Ended' })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Exit Application' }))
    expect(exitApplication).toHaveBeenCalledTimes(1)
    // leaving is the only way on: the world behind it stays covered until the page or engine goes
    expect(screen.getByRole('alertdialog', { name: 'Session Ended' })).toBeVisible()
  })

  it('Connection Error says so, and Continue goes back to the lobby on the web', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { rerender } = render(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading state={idle} /></>)
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS) })
    expect(screen.getByRole('alertdialog', { name: 'Connection Error' })).toBeVisible()
    expect(screen.getByText('We were unable to connect to Decentraland. Please verify your connection and retry.')).toBeVisible()
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Exit Application', 'Continue'])
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(returnToLobby).toHaveBeenCalledTimes(1)
    // a loading that finishes after all closes it
    rerender(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading={false} state={idle} /></>)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it.each([false, true])('waits for a World password before timing out loading (native %s)', (native) => {
    host.native = native
    vi.useFakeTimers()
    const view = (waitingForPassword: boolean) => (
      <><PopupHost /><LoadingFailure advances={0} loading waitingForPassword={waitingForPassword} state={idle} /></>
    )
    const { rerender } = render(view(false))
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS - 1) })
    rerender(view(true))
    act(() => { vi.advanceTimersByTime(2 * LOADING_TIMEOUT_MS) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    rerender(view(false))
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS - 1) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByRole('alertdialog', { name: 'Connection Error' })).toBeVisible()
  })

  it('on the desktop Connection Error only exits', () => {
    host.native = true
    vi.useFakeTimers()
    render(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading state={idle} /></>)
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS) })
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Exit Application'])
  })

  it('a loading that keeps moving forward never times out; one that stops for two minutes does', () => {
    vi.useFakeTimers()
    const { rerender } = render(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading state={idle} /></>)
    // a slow loading: a step forward every 90 s, for five minutes
    for (let step = 1; step <= 3; step++) {
      act(() => { vi.advanceTimersByTime(90_000) })
      rerender(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={step} loading state={idle} /></>)
    }
    expect(screen.queryByRole('alertdialog')).toBeNull()
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS) })
    expect(screen.getByRole('alertdialog', { name: 'Connection Error' })).toBeVisible()
    // Escape and the scrim leave it up: its buttons are the way on
    act(closeTopPopup)
    expect(screen.getByRole('alertdialog', { name: 'Connection Error' })).toBeVisible()
    // a step forward after the dialog closes it, and the loading goes on
    rerender(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={4} loading state={idle} /></>)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('a loading screen up for two minutes shows Connection Error, and a finished loading closes it', () => {
    vi.useFakeTimers()
    const { rerender } = render(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading state={idle} /></>)
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS - 1) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByRole('alertdialog', { name: 'Connection Error' })).toBeVisible()
    rerender(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading={false} state={idle} /></>)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    // the next loading gets its own two minutes
    rerender(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading state={idle} /></>)
    act(() => { vi.advanceTimersByTime(LOADING_TIMEOUT_MS - 1) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('Session Ended stays once shown, though the engine stops reporting it', () => {
    const { rerender } = render(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading={false} state={{ ...idle, sessionEnded: true }} /></>)
    expect(screen.getByRole('alertdialog', { name: 'Session Ended' })).toBeVisible()
    rerender(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading={false} state={null} /></>)
    expect(screen.getByRole('alertdialog', { name: 'Session Ended' })).toBeVisible()
  })

  it('the timer counts while the loading screen shows, which the editor and Create can cover', () => {
    expect(loadingScreenShown({ phase: 'entering', editorMode: 'off', createOpen: false })).toBe(true)
    expect(loadingScreenShown({ phase: 'entering', editorMode: 'edit', createOpen: false })).toBe(false)
    expect(loadingScreenShown({ phase: 'entering', editorMode: 'off', createOpen: true })).toBe(false)
    expect(loadingScreenShown({ phase: 'world', editorMode: 'off', createOpen: false })).toBe(false)
  })

  it('nothing shows without a cause', () => {
    render(<><PopupHost /><LoadingFailure waitingForPassword={false} advances={0} loading={false} state={null} /></>)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})
