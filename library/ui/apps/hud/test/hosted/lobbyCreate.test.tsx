// DOMAIN: Create over the startup lobby, in the real HUD: it opens with the world still held (the lobby's button, a new
// account, an `?editor` link), a scene opened from it is what enters the world, and leaving that scene comes back here.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { ToastHost, resetPopups } from '../../design'
import { EditorOffered } from '../../features/editorHost/EditorOffered'
import { LobbyHome } from '../../features/lobby/LobbyHome'
import { SessionProvider } from '../../features/session/SessionContext'
import { SIGNING_IN_PICK } from '../../features/session/useEngineSession'
import { enterAsGuest, fakeSession, renderSettled, type Harness } from '../harness'
import { forgetSession, renderHud } from '../hudApp'

// The App reads its entry url as it loads: jsdom is no browser the engine runs on, so the gate is skipped.
vi.hoisted(() => history.replaceState(null, '', '/?nogate=1&editor-features=experimental'))

vi.mock('../../features/session/useEngineSession', async (importOriginal) =>
  (await import('../capturedSession')).capturingSession(await importOriginal())
)
// the editor package is not served here
vi.mock('../../features/editorHost/EditorHost', () => ({ default: () => null }))

afterEach(() => {
  act(() => resetPopups())
  forgetSession()
})

async function startupLobby(): Promise<Harness> {
  const h = renderHud()
  await waitFor(() => expect(h.session()).not.toBeNull())
  await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
  act(() => h.session().login.exploreAsGuest())
  await waitFor(() => expect(h.session().phase).toBe('lobby'))
  await waitFor(() => expect(h.session().login.busy).toBe(false))
  return h
}

const loaded = (h: Harness): void => {
  h.driver.emit({ kind: 'event', name: 'playerReady' })
  h.driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
}
const travels = (h: Harness): number => h.driver.sentOf('teleport').length + h.driver.sentOf('changeRealm').length

describe('Create from the lobby', () => {
  it('opens over the startup lobby without entering the world, and closes back to it', async () => {
    const h = await startupLobby()
    fireEvent.click(await screen.findByRole('button', { name: 'Create with AI' }))
    await waitFor(() => expect(h.session().create.open).toBe(true))
    expect(h.session().phase).toBe('lobby')
    act(() => h.session().create.show(false))
    expect(h.session().phase).toBe('lobby')
    expect(travels(h)).toBe(0)
  })

  it('enters the world with the scene the editor opens, and comes back to the lobby without a travel', async () => {
    const h = await startupLobby()
    act(() => h.session().create.show(true))
    let arrived = (): void => {}
    let opening = Promise.resolve()
    act(() => {
      opening = h.session().editor.travel(() => new Promise((resolve) => (arrived = resolve)))
    })
    expect(h.session().phase).toBe('entering')
    await act(async () => {
      arrived()
      await opening
      loaded(h)
    })
    await waitFor(() => expect(h.session().phase).toBe('world'))
    let returned = false
    act(() => {
      returned = h.session().editor.returnToLobby()
    })
    expect(returned).toBe(true)
    expect(h.session().phase).toBe('lobby')
    expect(travels(h)).toBe(0)
  })

  it('stays in the lobby when the scene cannot be opened', async () => {
    const h = await startupLobby()
    await act(async () => {
      await expect(h.session().editor.travel(() => Promise.reject(new Error('no such realm')))).rejects.toThrow('no such realm')
    })
    expect(h.session().phase).toBe('lobby')
    expect(h.session().editor.returnToLobby()).toBe(false)
  })

  it('takes a new account to Create, not to Genesis Plaza', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    h.driver.welcome = { terms: true, newProfile: true }
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().welcome.newProfile).toBe(true))
    act(() => h.session().welcome.accept('Newcomer'))
    act(() => h.driver.emit({ kind: 'welcomeAccepted', ok: true }))
    await waitFor(() => expect(h.session().phase).toBe('lobby'))
    expect(h.session().create.open).toBe(true)
    expect(travels(h)).toBe(0)
  })

  it('does not open Create after an ordinary Jump In', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await enterAsGuest(h)
    expect(h.session().create.open).toBe(false)
  })

  it('takes the in-world lobby’s place', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await enterAsGuest(h)
    act(() => h.session().lobbyPage.toggle())
    fireEvent.click(await screen.findByRole('button', { name: 'Create with AI' }))
    await waitFor(() => expect(h.session().create.open).toBe(true))
    expect(h.session().lobbyPage.open).toBe(false)
  })

  it('is offered only where the page has the editor, and says why while the sign-in still runs', async () => {
    const session = fakeSession()
    session.login.busy = true
    const view = (offered: boolean): React.JSX.Element => (
      <SessionProvider value={session}>
        <EditorOffered.Provider value={offered}>
          <LobbyHome onPick={session.pickDestination} setEngineViewport={session.setEngineViewport} />
          <ToastHost />
        </EditorOffered.Provider>
      </SessionProvider>
    )
    const { rerender } = await renderSettled(view(false))
    expect(screen.queryByRole('button', { name: 'Create with AI' })).toBeNull()
    rerender(view(true))
    fireEvent.click(screen.getByRole('button', { name: 'Create with AI' }))
    expect(await screen.findByText(SIGNING_IN_PICK)).toBeInTheDocument()
    expect(session.create.show).not.toHaveBeenCalled()
  })
})
